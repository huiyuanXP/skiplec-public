import { describe, expect, it } from 'vitest'
import { GenerationRegistry } from './generationRegistry'

describe('GenerationRegistry', () => {
  it('cancel aborts the note signal for good and marks it deleted', () => {
    const registry = new GenerationRegistry()
    const signal = registry.signalFor('gen-1')

    registry.cancel('gen-1')

    expect(signal.aborted).toBe(true)
    expect(registry.isDeleted('gen-1')).toBe(true)
    expect(registry.signalFor('gen-1').aborted).toBe(true)
    expect(registry.signalFor('gen-2').aborted).toBe(false)
  })

  it('cancel before any work started still yields an aborted signal', () => {
    const registry = new GenerationRegistry()
    registry.cancel('gen-1')
    expect(registry.signalFor('gen-1').aborted).toBe(true)
  })

  it('runDeletion cancels the note once the server confirms the deletion', async () => {
    const registry = new GenerationRegistry()
    const signal = registry.signalFor('gen-1')
    const deletionSignal = registry.deletionSignalFor('gen-1')

    await expect(registry.runDeletion('gen-1', async () => 'deleted')).resolves.toBe('deleted')

    expect(signal.aborted).toBe(true)
    expect(deletionSignal.aborted).toBe(true)
    expect(registry.isDeleted('gen-1')).toBe(true)
    expect(registry.isStopped('gen-1')).toBe(true)
  })

  it('runDeletion keeps the same signals alive when the deletion fails', async () => {
    const registry = new GenerationRegistry()
    const signal = registry.signalFor('gen-1')
    const deletionSignal = registry.deletionSignalFor('gen-1')

    await expect(
      registry.runDeletion('gen-1', async () => {
        throw new Error('offline')
      }),
    ).rejects.toThrow('offline')

    expect(registry.signalFor('gen-1')).toBe(signal)
    expect(signal.aborted).toBe(false)
    expect(registry.deletionSignalFor('gen-1')).toBe(deletionSignal)
    expect(deletionSignal.aborted).toBe(false)
    expect(registry.isDeleted('gen-1')).toBe(false)
    expect(registry.isStopped('gen-1')).toBe(false)
  })

  it('settled waits for the deletion result, and a success cancels before it resolves', async () => {
    const registry = new GenerationRegistry()
    const signal = registry.signalFor('gen-1')
    let finish!: () => void
    const deletion = registry.runDeletion(
      'gen-1',
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        }),
    )
    let outcome: { aborted: boolean; deleted: boolean } | null = null
    const waiting = registry.settled('gen-1').then(() => {
      outcome = { aborted: signal.aborted, deleted: registry.isDeleted('gen-1') }
    })

    await Promise.resolve()
    expect(outcome).toBeNull()
    finish()
    await deletion
    await waiting

    expect(outcome).toEqual({ aborted: true, deleted: true })
  })

  it('settled resolves on a failed deletion without cancelling the note', async () => {
    const registry = new GenerationRegistry()
    const signal = registry.signalFor('gen-1')
    let fail!: (error: Error) => void
    const deletion = registry.runDeletion(
      'gen-1',
      () =>
        new Promise<void>((_, reject) => {
          fail = reject
        }),
    )
    const failure = deletion.catch(() => undefined)
    let resolved = false
    const waiting = registry.settled('gen-1').then(() => {
      resolved = true
    })

    await Promise.resolve()
    expect(resolved).toBe(false)
    fail(new Error('offline'))
    await failure
    await waiting

    expect(resolved).toBe(true)
    expect(signal.aborted).toBe(false)
    expect(registry.isDeleted('gen-1')).toBe(false)
  })

  it('afterDeletion runs callbacks now without a deletion and in arrival order after one settles', async () => {
    const registry = new GenerationRegistry()
    const order: string[] = []
    registry.afterDeletion('gen-1', () => order.push('immediate'))
    expect(order).toEqual(['immediate'])

    let finish!: () => void
    const deletion = registry.runDeletion(
      'gen-1',
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        }),
    )
    registry.afterDeletion('gen-1', () => order.push('first'))
    registry.afterDeletion('gen-1', () => order.push('second'))
    expect(order).toEqual(['immediate'])

    finish()
    await deletion
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(order).toEqual(['immediate', 'first', 'second'])

    registry.afterDeletion('gen-1', () => order.push('after'))
    expect(order).toEqual(['immediate', 'first', 'second', 'after'])
  })

  it('deletionSignalFor aborts on cancel, even before first use, and never on stopAll', () => {
    const registry = new GenerationRegistry()
    const signal = registry.deletionSignalFor('gen-1')

    registry.stopAll()
    expect(signal.aborted).toBe(false)
    expect(registry.deletionSignalFor('gen-2').aborted).toBe(false)

    registry.cancel('gen-1')
    expect(signal.aborted).toBe(true)
    expect(registry.deletionSignalFor('gen-3').aborted).toBe(false)

    const late = new GenerationRegistry()
    late.cancel('gen-4')
    expect(late.deletionSignalFor('gen-4').aborted).toBe(true)
  })

  it('stopAll stops existing and later notes without marking them deleted, and resume accepts work again', () => {
    const registry = new GenerationRegistry()
    const running = registry.signalFor('gen-1')

    registry.stopAll()

    expect(running.aborted).toBe(true)
    expect(registry.signalFor('gen-2').aborted).toBe(true)
    expect(registry.isStopped('gen-3')).toBe(true)
    expect(registry.isDeleted('gen-1')).toBe(false)

    const fresh = new GenerationRegistry()
    fresh.stopAll()
    fresh.resume()
    expect(fresh.signalFor('gen-1').aborted).toBe(false)
  })
})
