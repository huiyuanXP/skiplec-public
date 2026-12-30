// @vitest-environment node
import { describe, expect, expectTypeOf, it } from 'vitest'
import { createOperationClient, OperationError, type JobView, type OperationInput } from '@skiplec/client'

const input = { job_id: 'abc' }

describe('Operation client', () => {
  it('infers the request and response types, posts JSON and passes the signal through', async () => {
    const output = { task_id: 'abc', status: 'pending', progress: 0 }
    const { signal } = new AbortController()
    const client = createOperationClient(async (path, init) => {
      expect(path).toBe('/operations/job.get')
      expect(init.method).toBe('POST')
      expect(new Headers(init.headers).get('content-type')).toBe('application/json')
      expect(JSON.parse(String(init.body))).toEqual(input)
      expect(init.signal).toBe(signal)
      return Response.json(output)
    })
    const job = await client.call('job.get', input, { signal })

    expectTypeOf(client.call<'job.get'>)
      .parameter(1)
      .toEqualTypeOf<{ job_id: string }>()
    expectTypeOf<{ task_id: string }>().not.toMatchTypeOf<OperationInput<'job.get'>>()
    expectTypeOf(job).toEqualTypeOf<JobView>()
    expectTypeOf(job.task_id).toEqualTypeOf<string>()
    expectTypeOf(job.progress).toEqualTypeOf<number>()
    expect(job).toEqual(output)
  })

  it('starts a job with the requested operation and its input', async () => {
    const handle = { job_id: 'new', status: 'pending' }
    const client = createOperationClient(async (path, init) => {
      expect(path).toBe('/operations/job.start')
      expect(JSON.parse(String(init.body))).toEqual({ operation: 'note.enrich', input: { task_id: 'abc' } })
      return Response.json(handle)
    })
    await expect(client.call('note.enrich', { task_id: 'abc' })).resolves.toEqual(handle)
  })

  it.each([
    [400, 'job_required'],
    [400, 'not_a_job'],
    [403, 'forbidden'],
    [404, 'not_found'],
    [404, 'unknown_operation'],
    [409, 'conflict'],
    [422, 'invalid_input'],
    [500, 'internal_error'],
    [500, 'failed'],
    [503, 'unavailable'],
    [504, 'upstream_timeout'],
  ] as const)('preserves HTTP %i error %s and the original operation', async (status, code) => {
    const failure = { status, code, detail: 'Request rejected' }
    const client = createOperationClient(async () => Response.json(failure, { status }))
    const request = client.call('note.enrich', { task_id: 'abc' })
    await expect(request).rejects.toBeInstanceOf(OperationError)
    await expect(request).rejects.toMatchObject({ ...failure, operation: 'note.enrich', message: failure.detail })
  })

  it('keeps validation details and uses the structured message', async () => {
    const detail = { message: 'Invalid job', field: 'job_id' }
    const details = [{ loc: ['job_id'], type: 'missing' }]
    const client = createOperationClient(async () =>
      Response.json({ status: 422, code: 'invalid_input', detail, details }, { status: 422 }),
    )
    await expect(client.call('job.get', input)).rejects.toMatchObject({ message: detail.message, detail, details })
  })

  it('serializes other details and exposes retry_after', async () => {
    const detail = { reason: 'Busy' }
    const client = createOperationClient(async () =>
      Response.json({ status: 503, code: 'unavailable', detail, retry_after: '3' }, { status: 503 }),
    )
    await expect(client.call('job.get', input)).rejects.toMatchObject({
      message: JSON.stringify(detail),
      retryAfter: '3',
    })
  })

  it.each([
    [502, 'unavailable', '<html>Bad Gateway</html>'],
    [503, 'unavailable', ''],
    [504, 'unavailable', '{"error":"timeout"}'],
    [401, 'failed', '{"detail":"Unauthorized"}'],
    [200, 'failed', '<html>Sign in</html>'],
  ] as const)('maps unexpected HTTP %i bodies to %s and reads Retry-After', async (status, code, body) => {
    const client = createOperationClient(async () => new Response(body, { status, headers: { 'Retry-After': '5' } }))
    await expect(client.call('job.get', input)).rejects.toMatchObject({ status, code, retryAfter: '5' })
  })

  it('preserves transport errors', async () => {
    const error = new TypeError('Network unavailable')
    const client = createOperationClient(async () => {
      throw error
    })
    await expect(client.call('job.get', input)).rejects.toBe(error)
  })
})
