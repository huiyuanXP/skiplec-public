"""Tests for S3 service."""

import io
from datetime import datetime
from unittest.mock import MagicMock, patch
from urllib.parse import parse_qs, quote, urlparse

import boto3
import pytest
from botocore.exceptions import ClientError

from app.core.config import settings


@pytest.mark.parametrize("session_token", [None, "test-session-token"], ids=["static", "temporary"])
def test_presigned_urls_use_sigv4_in_the_bucket_region(monkeypatch, session_token):
    """AWS has no endpoint configured; botocore would presign SigV2 in ap-southeast-1."""
    from app.shared.s3_service import S3Service

    monkeypatch.setattr(settings, "S3_ENDPOINT_URL", None)
    monkeypatch.setattr(settings, "S3_PRESIGN_ENDPOINT_URL", None)
    monkeypatch.setattr(settings, "AWS_REGION", "ap-southeast-1")
    monkeypatch.setattr(boto3, "DEFAULT_SESSION", None)
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", "test-access-key")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "test-secret-key")
    if session_token:
        monkeypatch.setenv("AWS_SESSION_TOKEN", session_token)
    else:
        monkeypatch.delenv("AWS_SESSION_TOKEN", raising=False)
    service = S3Service(bucket_name="my-bucket")

    urls = [
        service.generate_signed_url("exports/a.zip", content_disposition='attachment; filename="a.zip"'),
        service.generate_presigned_upload_url("uploads/a.pdf", content_type="application/pdf"),
    ]

    for url in urls:
        parsed = urlparse(url)
        query = parse_qs(parsed.query)
        assert parsed.hostname.endswith(".amazonaws.com")
        assert query["X-Amz-Algorithm"] == ["AWS4-HMAC-SHA256"]
        assert query["X-Amz-Credential"][0].split("/")[2:] == ["ap-southeast-1", "s3", "aws4_request"]
        assert query.get("X-Amz-Security-Token") == ([session_token] if session_token else None)


def test_separate_presign_client_signs_for_the_region_override(monkeypatch):
    from app.shared.s3_service import S3Service

    monkeypatch.setattr(settings, "S3_ENDPOINT_URL", "http://object-storage:9000")
    monkeypatch.setattr(settings, "S3_PRESIGN_ENDPOINT_URL", "http://localhost:9000")
    monkeypatch.setattr(settings, "AWS_REGION", "ap-southeast-1")
    service = S3Service(bucket_name="my-bucket", region_name="us-east-2")

    urls = [
        service.generate_signed_url("exports/a.zip"),
        service.generate_presigned_upload_url("uploads/a.pdf"),
    ]

    for url in urls:
        assert parse_qs(urlparse(url).query)["X-Amz-Credential"][0].split("/")[2] == "us-east-2"


def test_same_origin_presigned_urls_preserve_signed_encoding(monkeypatch):
    from app.shared.s3_service import S3Service

    monkeypatch.setattr(settings, "S3_ENDPOINT_URL", "http://object-storage:9000")
    monkeypatch.setattr(settings, "S3_PRESIGN_ENDPOINT_URL", "/")
    service = S3Service(bucket_name="my-bucket")
    key = "exports/讲义 第1章.pdf"
    disposition = f"attachment; filename*=UTF-8''{quote('讲义 第1章.pdf')}"

    download = service.generate_signed_url(key, content_disposition=disposition)
    upload = service.generate_presigned_upload_url(key, content_type="application/pdf")
    for url in (download, upload):
        assert url.startswith(f"/my-bucket/{quote(key)}?")
        query = parse_qs(urlparse(url).query)
        assert query["X-Amz-Algorithm"] == ["AWS4-HMAC-SHA256"]
        assert query["X-Amz-Signature"]
    assert f"response-content-disposition={quote(disposition, safe='')}" in download


class TestS3Service:
    def test_init_service(self):
        """Test S3 service initialization."""
        with patch("app.shared.s3_service.client.boto3") as mock_boto:
            mock_boto.client.return_value = MagicMock()

            from app.shared.s3_service import S3Service

            service = S3Service(bucket_name="test-bucket")
            assert service is not None
            assert service.bucket_name == "test-bucket"

    def test_upload_file(self, test_data_dir):
        """Test uploading file to S3."""
        with patch("app.shared.s3_service.client.boto3") as mock_boto:
            mock_client = MagicMock()
            mock_client.upload_file.return_value = None
            mock_boto.client.return_value = mock_client

            from app.shared.s3_service import S3Service

            # Create a test file
            test_file = test_data_dir / "upload_test.txt"
            test_file.write_text("Test content for upload", encoding="utf-8")

            service = S3Service(bucket_name="test-bucket")
            result = service.upload_file(local_file_path=str(test_file), destination_key="uploads/test.txt")

            assert result is True
            mock_client.upload_file.assert_called_once()

    def test_upload_file_with_content_type(self, test_data_dir):
        """Test uploading file with specific content type."""
        with patch("app.shared.s3_service.client.boto3") as mock_boto:
            mock_client = MagicMock()
            mock_client.upload_file.return_value = None
            mock_boto.client.return_value = mock_client

            from app.shared.s3_service import S3Service

            test_file = test_data_dir / "upload_test.html"
            test_file.write_text("<html></html>", encoding="utf-8")

            service = S3Service(bucket_name="test-bucket")
            result = service.upload_file(
                local_file_path=str(test_file), destination_key="uploads/test.html", content_type="text/html"
            )

            assert result is True
            # Verify ExtraArgs was passed with ContentType
            call_args = mock_client.upload_file.call_args
            assert "ExtraArgs" in call_args[1] or (len(call_args[0]) > 3 and "ContentType" in call_args[0][3])

    def test_download_file(self, test_data_dir):
        """Test downloading file from S3."""
        with patch("app.shared.s3_service.client.boto3") as mock_boto:
            mock_client = MagicMock()
            mock_client.download_file.return_value = None
            mock_boto.client.return_value = mock_client

            from app.shared.s3_service import S3Service

            destination = test_data_dir / "download_test.txt"

            service = S3Service(bucket_name="test-bucket")
            result = service.download_file(source_key="downloads/test.txt", destination_file_path=str(destination))

            assert result is True
            mock_client.download_file.assert_called_once()

    def test_list_files(self):
        """Test listing files in S3 bucket."""
        with patch("app.shared.s3_service.client.boto3") as mock_boto:
            mock_client = MagicMock()
            mock_paginator = MagicMock()
            mock_paginator.paginate.return_value = [{
                "Contents": [
                    {"Key": "folder/file1.txt", "Size": 1000, "LastModified": datetime.now()},
                    {"Key": "folder/file2.txt", "Size": 2000, "LastModified": datetime.now()},
                ]
            }]
            mock_client.get_paginator.return_value = mock_paginator
            mock_boto.client.return_value = mock_client

            from app.shared.s3_service import S3Service

            service = S3Service(bucket_name="test-bucket")
            files = service.list_files(prefix="folder/")

            assert files is not None
            assert len(files) == 2
            assert files[0]["name"] == "folder/file1.txt"
            assert files[1]["size"] == 2000

    def test_list_files_empty(self):
        """Test listing files when bucket is empty."""
        with patch("app.shared.s3_service.client.boto3") as mock_boto:
            mock_client = MagicMock()
            mock_paginator = MagicMock()
            mock_paginator.paginate.return_value = [{}]
            mock_client.get_paginator.return_value = mock_paginator
            mock_boto.client.return_value = mock_client

            from app.shared.s3_service import S3Service

            service = S3Service(bucket_name="test-bucket")
            files = service.list_files(prefix="empty/")

            assert files is not None
            assert len(files) == 0

    def test_list_files_strict_raises_client_error(self):
        """Test strict listing propagates S3 errors."""
        with patch("app.shared.s3_service.client.boto3") as mock_boto:
            mock_client = MagicMock()
            mock_paginator = MagicMock()
            mock_paginator.paginate.side_effect = ClientError(
                {"Error": {"Code": "AccessDenied", "Message": "denied"}},
                "ListObjectsV2",
            )
            mock_client.get_paginator.return_value = mock_paginator
            mock_boto.client.return_value = mock_client

            from app.shared.s3_service import S3Service

            service = S3Service(bucket_name="test-bucket")
            try:
                service.list_files_strict(prefix="folder/")
            except ClientError as exc:
                assert exc.response["Error"]["Code"] == "AccessDenied"
            else:
                raise AssertionError("Expected ClientError")

    def test_delete_file(self):
        """Test deleting file from S3."""
        with patch("app.shared.s3_service.client.boto3") as mock_boto:
            mock_client = MagicMock()
            mock_client.delete_object.return_value = None
            mock_boto.client.return_value = mock_client

            from app.shared.s3_service import S3Service

            service = S3Service(bucket_name="test-bucket")
            result = service.delete_file(key="folder/file.txt")

            assert result is True
            mock_client.delete_object.assert_called_once_with(Bucket="test-bucket", Key="folder/file.txt")

    def test_file_exists_true(self):
        """Test checking if file exists (file exists case)."""
        with patch("app.shared.s3_service.client.boto3") as mock_boto:
            mock_client = MagicMock()
            mock_client.head_object.return_value = {"ContentLength": 1000}
            mock_boto.client.return_value = mock_client

            from app.shared.s3_service import S3Service

            service = S3Service(bucket_name="test-bucket")
            # Use list_files or head_object to check existence
            # S3Service might not have file_exists, so we test via list_files
            mock_paginator = MagicMock()
            mock_paginator.paginate.return_value = [{
                "Contents": [{"Key": "folder/file.txt", "Size": 1000, "LastModified": datetime.now()}]
            }]
            mock_client.get_paginator.return_value = mock_paginator
            files = service.list_files(prefix="folder/file.txt")

            assert len(files) > 0

    def test_file_exists_false(self):
        """Test checking if file exists (file does not exist case)."""
        with patch("app.shared.s3_service.client.boto3") as mock_boto:
            mock_client = MagicMock()
            mock_paginator = MagicMock()
            mock_paginator.paginate.return_value = [{}]  # No Contents
            mock_client.get_paginator.return_value = mock_paginator
            mock_boto.client.return_value = mock_client

            from app.shared.s3_service import S3Service

            service = S3Service(bucket_name="test-bucket")
            files = service.list_files(prefix="nonexistent/file.txt")

            assert len(files) == 0

    def test_upload_file_error(self, test_data_dir):
        """Test handling upload errors."""
        with patch("app.shared.s3_service.client.boto3") as mock_boto:
            mock_client = MagicMock()
            mock_client.upload_file.side_effect = ClientError(
                {"Error": {"Code": "AccessDenied", "Message": "Access Denied"}}, "PutObject"
            )
            mock_boto.client.return_value = mock_client

            from app.shared.s3_service import S3Service

            test_file = test_data_dir / "error_test.txt"
            test_file.write_text("Test content", encoding="utf-8")

            service = S3Service(bucket_name="test-bucket")
            result = service.upload_file(local_file_path=str(test_file), destination_key="uploads/test.txt")

            assert result is False

    def test_download_file_not_found(self, test_data_dir):
        """Test downloading non-existent file."""
        with patch("app.shared.s3_service.client.boto3") as mock_boto:
            mock_client = MagicMock()
            mock_client.download_file.side_effect = ClientError(
                {"Error": {"Code": "404", "Message": "Not Found"}}, "GetObject"
            )
            mock_boto.client.return_value = mock_client

            from app.shared.s3_service import S3Service

            destination = test_data_dir / "not_found_test.txt"

            service = S3Service(bucket_name="test-bucket")
            result = service.download_file(source_key="nonexistent/file.txt", destination_file_path=str(destination))

            assert result is False

    def test_generate_signed_url(self):
        """Test generating presigned URL."""
        with patch("app.shared.s3_service.client.boto3") as mock_boto:
            mock_client = MagicMock()
            mock_client.generate_presigned_url.return_value = "https://s3.example.com/test/file.txt?signed=xxx"
            mock_boto.client.return_value = mock_client

            from app.shared.s3_service import S3Service

            service = S3Service(bucket_name="test-bucket")
            url = service.generate_signed_url(key="test/file.txt", expiration_seconds=3600)

            assert url is not None
            assert "https://" in url

    def test_create_bucket(self):
        """Test creating a bucket."""
        with patch("app.shared.s3_service.client.boto3") as mock_boto:
            mock_client = MagicMock()
            mock_client.create_bucket.return_value = None
            mock_boto.client.return_value = mock_client

            from app.shared.s3_service import S3Service

            service = S3Service(bucket_name="test-bucket")
            result = service.create_bucket(bucket_name="new-bucket")

            assert result is True
            mock_client.create_bucket.assert_called_once()

    def test_list_buckets(self):
        """Test listing all buckets."""
        with patch("app.shared.s3_service.client.boto3") as mock_boto:
            mock_client = MagicMock()
            mock_client.list_buckets.return_value = {
                "Buckets": [
                    {"Name": "bucket1"},
                    {"Name": "bucket2"},
                ]
            }
            mock_boto.client.return_value = mock_client

            from app.shared.s3_service import S3Service

            service = S3Service(bucket_name="test-bucket")
            buckets = service.list_buckets()

            assert buckets is not None
            assert len(buckets) == 2
            assert "bucket1" in buckets

    def test_object_exists_true(self):
        """Test object_exists when object exists."""
        with patch("app.shared.s3_service.client.boto3") as mock_boto:
            mock_client = MagicMock()
            mock_client.head_object.return_value = {"ContentLength": 42}
            mock_boto.client.return_value = mock_client

            from app.shared.s3_service import S3Service

            service = S3Service(bucket_name="test-bucket")
            assert service.object_exists("folder/file.txt") is True
            mock_client.head_object.assert_called_once_with(Bucket="test-bucket", Key="folder/file.txt")

    def test_object_exists_false(self):
        """Test object_exists when object does not exist."""
        with patch("app.shared.s3_service.client.boto3") as mock_boto:
            mock_client = MagicMock()
            mock_client.head_object.side_effect = ClientError(
                {"Error": {"Code": "404", "Message": "Not Found"}}, "HeadObject"
            )
            mock_boto.client.return_value = mock_client

            from app.shared.s3_service import S3Service

            service = S3Service(bucket_name="test-bucket")
            assert service.object_exists("nonexistent.txt") is False

    def test_get_object_metadata(self):
        """Test get_object_metadata returns size and last_modified."""
        with patch("app.shared.s3_service.client.boto3") as mock_boto:
            mock_client = MagicMock()
            mock_client.head_object.return_value = {
                "ContentLength": 100,
                "LastModified": datetime(2025, 1, 1, 12, 0, 0),
            }
            mock_boto.client.return_value = mock_client

            from app.shared.s3_service import S3Service

            service = S3Service(bucket_name="test-bucket")
            meta = service.get_object_metadata("path/to/file.txt")
            assert meta is not None
            assert meta["size"] == 100
            assert meta["last_modified"] == datetime(2025, 1, 1, 12, 0, 0)

    def test_get_object_metadata_strict_propagates_storage_errors(self):
        """Strict metadata reads keep storage failures visible while default reads record and return None."""
        with patch("app.shared.s3_service.client.boto3") as mock_boto:
            mock_client = MagicMock()
            mock_client.head_object.side_effect = ClientError(
                {"Error": {"Code": "AccessDenied", "Message": "Denied"}}, "HeadObject"
            )
            mock_boto.client.return_value = mock_client

            from app.shared.s3_service import S3Service

            service = S3Service(bucket_name="test-bucket")
            assert service.get_object_metadata("path/secret.txt") is None
            with pytest.raises(ClientError):
                service.get_object_metadata("path/secret.txt", strict=True)

    def test_get_object_range_requests_inclusive_byte_range(self):
        """get_object_range forwards the inclusive Range header."""
        with patch("app.shared.s3_service.client.boto3") as mock_boto:
            mock_client = MagicMock()
            mock_client.get_object.return_value = {"Body": io.BytesIO(b"mid")}
            mock_boto.client.return_value = mock_client

            from app.shared.s3_service import S3Service

            service = S3Service(bucket_name="test-bucket")
            result = service.get_object_range("path/video.mp4", 4, 6)
            assert result is not None
            assert result["Body"].read() == b"mid"
            mock_client.get_object.assert_called_once_with(
                Bucket="test-bucket", Key="path/video.mp4", Range="bytes=4-6"
            )

    def test_get_object_range_missing_key_returns_none(self):
        """Missing objects return None while other storage failures propagate."""
        with patch("app.shared.s3_service.client.boto3") as mock_boto:
            mock_client = MagicMock()
            mock_client.get_object.side_effect = ClientError(
                {"Error": {"Code": "NoSuchKey", "Message": "Not Found"}}, "GetObject"
            )
            mock_boto.client.return_value = mock_client

            from app.shared.s3_service import S3Service

            service = S3Service(bucket_name="test-bucket")
            assert service.get_object_range("path/absent.mp4", 0, 10) is None

            mock_client.get_object.side_effect = ClientError(
                {"Error": {"Code": "AccessDenied", "Message": "Denied"}}, "GetObject"
            )
            with pytest.raises(ClientError):
                service.get_object_range("path/secret.mp4", 0, 10)

    def test_get_object_range_zero_byte_object_from_start_returns_none(self):
        """S3 answers an unsatisfiable range on an empty object; offset 0 means empty content."""
        with patch("app.shared.s3_service.client.boto3") as mock_boto:
            mock_client = MagicMock()
            mock_client.get_object.side_effect = ClientError(
                {
                    "Error": {"Code": "InvalidRange", "Message": "The requested range is not satisfiable"},
                    "ResponseMetadata": {"HTTPStatusCode": 416},
                },
                "GetObject",
            )
            mock_boto.client.return_value = mock_client

            from app.shared.s3_service import S3Service

            service = S3Service(bucket_name="test-bucket")
            assert service.get_object_range("path/empty.md", 0, 1024) is None
            with pytest.raises(ClientError):
                service.get_object_range("path/video.mp4", 4, 6)

    def test_get_object_bytes(self):
        """Test get_object_bytes returns body bytes."""
        with patch("app.shared.s3_service.client.boto3") as mock_boto:
            mock_client = MagicMock()
            mock_client.get_object.return_value = {"Body": io.BytesIO(b"hello world")}
            mock_boto.client.return_value = mock_client

            from app.shared.s3_service import S3Service

            service = S3Service(bucket_name="test-bucket")
            data = service.get_object_bytes("path/file.txt")
            assert data == b"hello world"

    def test_put_object_bytes(self):
        """Test put_object_bytes uploads bytes."""
        with patch("app.shared.s3_service.client.boto3") as mock_boto:
            mock_client = MagicMock()
            mock_client.put_object.return_value = {}
            mock_boto.client.return_value = mock_client

            from app.shared.s3_service import S3Service

            service = S3Service(bucket_name="test-bucket")
            result = service.put_object_bytes("path/file.txt", b"content", content_type="text/plain")
            assert result is True
            mock_client.put_object.assert_called_once()
            call_kw = mock_client.put_object.call_args[1]
            assert call_kw["Bucket"] == "test-bucket"
            assert call_kw["Key"] == "path/file.txt"
            assert call_kw["Body"] == b"content"
            assert call_kw["ContentType"] == "text/plain"


def _service_with_mock_client(client: MagicMock):
    from app.shared.s3_service import S3Service

    with patch("app.shared.s3_service.client.boto3") as mock_boto:
        mock_boto.client.return_value = client
        return S3Service(bucket_name="test-bucket")


def _denied(operation: str) -> ClientError:
    return ClientError({"Error": {"Code": "AccessDenied", "Message": "Denied"}}, operation)


def test_a_failed_upload_reports_failure(tmp_path):
    client = MagicMock()
    client.upload_file.side_effect = _denied("PutObject")
    source = tmp_path / "upload.txt"
    source.write_text("content", encoding="utf-8")

    assert _service_with_mock_client(client).upload_file(str(source), "uploads/test.txt") is False


def test_strict_reads_keep_storage_errors_visible():
    client = MagicMock()
    client.head_object.side_effect = _denied("HeadObject")
    client.get_paginator.return_value.paginate.side_effect = _denied("ListObjectsV2")
    service = _service_with_mock_client(client)

    assert service.get_object_metadata("path/secret.txt") is None
    with pytest.raises(ClientError):
        service.get_object_metadata("path/secret.txt", strict=True)
    with pytest.raises(ClientError):
        service.list_files_strict(prefix="folder/")
