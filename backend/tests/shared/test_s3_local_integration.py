"""Object storage contract against the SeaweedFS service of the backend test stack."""

import socket
from urllib.parse import quote, urlparse
from uuid import uuid4

import boto3
import httpx
import pytest
from botocore.exceptions import ClientError

from app.core.config import settings
from app.shared.s3_service import S3Service
from app.shared.s3_service.client import _build_s3_client_kwargs

SIGV4_MARKER = "X-Amz-Algorithm=AWS4-HMAC-SHA256"


@pytest.fixture
def storage_host() -> str:
    host = urlparse(settings.S3_ENDPOINT_URL or "").hostname
    assert host == "object-storage-test", "integration test must never target AWS"
    return host


@pytest.fixture
def presigning_service(storage_host, monkeypatch) -> S3Service:
    """A service whose separate presign client is reachable from the test container."""
    # A second address for the same server: the browser-facing endpoint differs from the internal one.
    presign_url = f"http://{socket.gethostbyname(storage_host)}:{urlparse(settings.S3_ENDPOINT_URL).port}"
    monkeypatch.setattr(settings, "S3_PRESIGN_ENDPOINT_URL", presign_url)
    service = S3Service()
    assert service._presign_client is not service.s3_client
    return service


@pytest.mark.integration
def test_object_round_trip(storage_host):
    service = S3Service()
    key = f"ci/round-trip/{uuid4()}.txt"
    payload = b"skiplec local CI"

    try:
        assert service.put_object_bytes(key, payload, content_type="text/plain")
        assert service.object_exists(key)
        assert service.get_object_bytes(key) == payload
    finally:
        service.delete_file(key)

    assert not service.object_exists(key)


@pytest.mark.integration
def test_presigned_upload_stores_the_object(presigning_service):
    service = presigning_service
    key = f"ci/presigned-upload/{uuid4()}.pdf"
    payload = b"%PDF-1.7 skiplec presigned upload"

    try:
        url = service.generate_presigned_upload_url(key, content_type="application/pdf")
        assert SIGV4_MARKER in url

        rejected = httpx.put(url, content=payload, headers={"Content-Type": "text/plain"})
        assert rejected.status_code == 403
        assert not service.object_exists(key)

        uploaded = httpx.put(url, content=payload, headers={"Content-Type": "application/pdf"})
        assert uploaded.status_code == 200, uploaded.text
        assert service.get_object_bytes(key) == payload
        assert service.s3_client.head_object(Bucket=service.bucket_name, Key=key)["ContentType"] == "application/pdf"
    finally:
        service.delete_file(key)


@pytest.mark.integration
def test_presigned_download_applies_the_file_name(presigning_service):
    service = presigning_service
    key = f"ci/presigned-download/{uuid4()}.zip"
    payload = b"skiplec account export"
    disposition = "attachment; filename=\"skiplec-export.zip\"; filename*=UTF-8''skiplec%20%E5%AF%BC%E5%87%BA.zip"

    try:
        assert service.put_object_bytes(key, payload, content_type="application/zip")
        url = service.generate_signed_url(key, content_disposition=disposition)
        assert SIGV4_MARKER in url

        downloaded = httpx.get(url)
        assert downloaded.status_code == 200, downloaded.text
        assert downloaded.content == payload
        assert downloaded.headers["content-disposition"] == disposition

        assert "skiplec-export.zip" in url
        tampered = httpx.get(url.replace("skiplec-export.zip", "other-name.zip"))
        assert tampered.status_code == 403
    finally:
        service.delete_file(key)


def _error_code(error: pytest.ExceptionInfo) -> str:
    return error.value.response["Error"]["Code"]


@pytest.fixture
def prefix(storage_host):
    """A unique key prefix, emptied after the test."""
    service = S3Service()
    value = f"ci/{uuid4()}/"
    yield value
    keys = [{"Key": item["name"]} for item in service.list_files_strict(value)]
    for start in range(0, len(keys), 1000):
        service.s3_client.delete_objects(Bucket=service.bucket_name, Delete={"Objects": keys[start : start + 1000]})


@pytest.mark.integration
def test_same_origin_presigned_requests_use_the_internal_host(prefix, storage_host, monkeypatch):
    monkeypatch.setattr(settings, "S3_PRESIGN_ENDPOINT_URL", "/")
    service = S3Service()
    endpoint = urlparse(settings.S3_ENDPOINT_URL)
    origin = f"{endpoint.scheme}://{socket.gethostbyname(storage_host)}:{endpoint.port}"
    key = f"{prefix}讲义 第1章.mp4"
    payload = b"skiplec video"
    upload = service.generate_presigned_upload_url(key, content_type="video/mp4")
    download = service.generate_signed_url(key)

    # The proxy connects to the storage IP and restores the Host used by SigV4.
    with httpx.Client(base_url=origin, headers={"Host": endpoint.netloc}) as client:
        uploaded = client.put(upload, content=payload, headers={"Content-Type": "video/mp4"})
        assert uploaded.status_code == 200, uploaded.text
        downloaded = client.get(download)
        assert (downloaded.status_code, downloaded.content) == (200, payload)
        partial = client.get(download, headers={"Range": "bytes=2-5"})
        assert (partial.status_code, partial.content) == (206, payload[2:6])
        assert client.get(download, headers={"Host": "web.example.test"}).status_code == 403


@pytest.mark.integration
def test_anonymous_requests_are_refused(prefix):
    service = S3Service()
    key = f"{prefix}private.txt"
    assert service.put_object_bytes(key, b"private", content_type="text/plain")
    bucket_url = f"{settings.S3_ENDPOINT_URL}/{service.bucket_name}"

    assert httpx.get(f"{bucket_url}/{key}").status_code == 403
    assert httpx.get(bucket_url, params={"list-type": "2"}).status_code == 403
    assert httpx.put(f"{bucket_url}/{prefix}anonymous.txt", content=b"x").status_code == 403
    assert httpx.delete(f"{bucket_url}/{key}").status_code == 403
    assert httpx.put(f"{settings.S3_ENDPOINT_URL}/anonymous-{uuid4().hex}").status_code == 403
    assert service.get_object_bytes(key, strict=True) == b"private"
    assert not service.object_exists(f"{prefix}anonymous.txt", strict=True)


@pytest.mark.integration
def test_wrong_secret_is_refused(prefix):
    service = S3Service()
    kwargs = _build_s3_client_kwargs() | {"aws_secret_access_key": "wrong-secret"}

    with pytest.raises(ClientError) as error:
        boto3.client("s3", **kwargs).list_objects_v2(Bucket=service.bucket_name, Prefix=prefix)

    assert _error_code(error) == "SignatureDoesNotMatch"


@pytest.mark.integration
def test_missing_bucket_rejects_writes(storage_host):
    bucket = f"missing-{uuid4().hex}"
    service = S3Service(bucket_name=bucket)

    with pytest.raises(ClientError) as error:
        service.s3_client.put_object(Bucket=bucket, Key="a.txt", Body=b"a")

    assert _error_code(error) == "NoSuchBucket"
    assert bucket not in service.list_buckets()


@pytest.mark.integration
def test_overwrite_replaces_content_and_type(prefix):
    service = S3Service()
    key = f"{prefix}note.md"

    assert service.put_object_bytes(key, b"first version, the longer one", content_type="text/markdown")
    assert service.put_object_bytes(key, b"second", content_type="text/plain")

    assert service.get_object_bytes(key, strict=True) == b"second"
    head = service.s3_client.head_object(Bucket=service.bucket_name, Key=key)
    assert (head["ContentLength"], head["ContentType"]) == (6, "text/plain")
    assert [item["size"] for item in service.list_files_strict(prefix)] == [6]


@pytest.mark.integration
def test_range_reads(prefix, presigning_service):
    service = presigning_service
    key = f"{prefix}video.bin"
    # SeaweedFS stores objects in 4 MiB chunks, so the payload spans three of them.
    chunk = 4 * 1024 * 1024
    payload = bytes(range(251)) * ((2 * chunk) // 251 + 100)
    assert service.put_object_bytes(key, payload)

    def read(start: int, end: int) -> bytes:
        return service.get_object_range(key, start, end)["Body"].read()

    assert read(0, 1023) == payload[:1024]
    assert read(chunk - 10, chunk + 9) == payload[chunk - 10 : chunk + 10]
    assert read(len(payload) - 1, len(payload) - 1) == payload[-1:]
    assert read(len(payload) - 5, len(payload) + 100) == payload[-5:]
    with pytest.raises(ClientError) as error:
        service.get_object_range(key, len(payload), len(payload) + 1)
    assert error.value.response["ResponseMetadata"]["HTTPStatusCode"] == 416

    empty = f"{prefix}empty.bin"
    assert service.put_object_bytes(empty, b"")
    assert service.get_object_range(empty, 0, 1023) is None
    assert service.get_object_range(f"{prefix}missing.bin", 0, 1023) is None

    url = service.generate_signed_url(key)
    partial = httpx.get(url, headers={"Range": "bytes=10-19"})
    assert (partial.status_code, partial.content) == (206, payload[10:20])
    assert partial.headers["content-range"] == f"bytes 10-19/{len(payload)}"


@pytest.mark.integration
def test_listing_follows_every_page(prefix):
    service = S3Service()
    keys = {f"{prefix}{index}.txt" for index in range(5)}
    for key in keys:
        assert service.put_object_bytes(key, b"x")
    pages = []

    def two_per_page(params, **_):
        params["MaxKeys"] = 2
        pages.append(params.get("ContinuationToken"))

    service.s3_client.meta.events.register("before-parameter-build.s3.ListObjectsV2", two_per_page)

    assert {item["name"] for item in service.list_files_strict(prefix)} == keys
    assert len(pages) == 3


@pytest.mark.integration
@pytest.mark.parametrize("name", ["讲义 第1章.pdf", "a+b=c & d#e?f%20.md", "quote's (1).txt"])
def test_special_character_keys_copy_and_download(prefix, presigning_service, name):
    service = presigning_service
    source, target = f"{prefix}{name}", f"{prefix}copy/{name}"
    assert service.put_object_bytes(source, b"payload", content_type="application/pdf")

    service.s3_client.copy_object(
        Bucket=service.bucket_name, CopySource={"Bucket": service.bucket_name, "Key": source}, Key=target
    )

    assert {item["name"] for item in service.list_files_strict(prefix)} == {source, target}
    assert service.s3_client.head_object(Bucket=service.bucket_name, Key=target)["ContentType"] == "application/pdf"
    disposition = f"attachment; filename*=UTF-8''{quote(name)}"
    downloaded = httpx.get(service.generate_signed_url(target, content_disposition=disposition))
    assert (downloaded.status_code, downloaded.content) == (200, b"payload")
    assert downloaded.headers["content-disposition"] == disposition


@pytest.mark.integration
def test_copying_a_missing_object_raises_no_such_key(prefix):
    service = S3Service()

    with pytest.raises(service.s3_client.exceptions.NoSuchKey):
        service.s3_client.copy_object(
            Bucket=service.bucket_name,
            CopySource={"Bucket": service.bucket_name, "Key": f"{prefix}missing.pdf"},
            Key=f"{prefix}copy.pdf",
        )

    assert service.list_files_strict(prefix) == []
