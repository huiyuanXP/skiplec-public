import { describe, expect, it } from 'vitest'
import {
  isLoopbackHost,
  isPrivateAddress,
  modelAfterEndpointChange,
  transcriptionModelSuggestions,
} from './transcriptionModels'

describe('transcriptionModelSuggestions', () => {
  it('lists common transcription models for each known connection host first', () => {
    expect(transcriptionModelSuggestions({ base_url: 'https://openrouter.ai/api/v1', model_ids: [] })).toEqual([
      'openai/whisper-large-v3-turbo',
      'openai/whisper-1',
    ])
    expect(transcriptionModelSuggestions({ base_url: 'https://api.openai.com/v1', model_ids: [] })).toEqual([
      'whisper-1',
      'gpt-4o-transcribe',
    ])
    expect(transcriptionModelSuggestions({ base_url: 'https://api.groq.com/openai/v1', model_ids: [] })).toEqual([
      'whisper-large-v3-turbo',
    ])
    expect(transcriptionModelSuggestions({ base_url: 'https://api.mistral.ai/v1', model_ids: [] })).toEqual([
      'voxtral-mini-latest',
    ])
  })

  it('appends matching endpoint model ids after the host suggestions without duplicates', () => {
    const suggestions = transcriptionModelSuggestions({
      base_url: 'https://api.openai.com/v1',
      model_ids: [
        'whisper-1',
        'gpt-4o-mini',
        'my-transcribe-model',
        'stt-large',
        'Parakeet-v2',
        'SenseVoiceSmall',
        'asr-model',
        'chat-model',
      ],
    })
    expect(suggestions).toEqual([
      'whisper-1',
      'gpt-4o-transcribe',
      'my-transcribe-model',
      'stt-large',
      'Parakeet-v2',
      'SenseVoiceSmall',
      'asr-model',
    ])
  })

  it('matches hosts without a scheme and ignores unknown or invalid addresses', () => {
    expect(transcriptionModelSuggestions({ base_url: 'not a url', model_ids: ['whisper-local'] })).toEqual([
      'whisper-local',
    ])
    expect(transcriptionModelSuggestions(null)).toEqual([])
  })
})

describe('modelAfterEndpointChange', () => {
  it('fills the first suggestion for an empty or previous suggested model', () => {
    expect(modelAfterEndpointChange(['old-a'], ['new-a', 'new-b'], '')).toBe('new-a')
    expect(modelAfterEndpointChange(['old-a'], ['new-a', 'new-b'], '  ')).toBe('new-a')
    expect(modelAfterEndpointChange(['old-a', 'old-b'], ['new-a'], 'old-b')).toBe('new-a')
    expect(modelAfterEndpointChange(['old-a'], [], 'old-a')).toBe('')
  })

  it('keeps a handwritten model', () => {
    expect(modelAfterEndpointChange(['old-a'], ['new-a'], 'my-whisper')).toBe('my-whisper')
  })
})

describe('isPrivateAddress', () => {
  it.each([
    'http://localhost:8000/v1',
    'http://127.0.0.1:8000/v1',
    'http://host.docker.internal:8000/v1',
    'http://192.168.1.5:8000/v1',
    'http://10.0.0.8:8000/v1',
    'http://whisper:8000/v1',
  ])('treats %s as private', (baseUrl) => {
    expect(isPrivateAddress(baseUrl)).toBe(true)
  })

  it.each(['https://openrouter.ai/api/v1', 'https://api.openai.com/v1', 'https://203.0.113.8/v1'])(
    'treats %s as public',
    (baseUrl) => {
      expect(isPrivateAddress(baseUrl)).toBe(false)
    },
  )
})

describe('isLoopbackHost', () => {
  it('matches only localhost and 127.0.0.1', () => {
    expect(isLoopbackHost('http://localhost:8000/v1')).toBe(true)
    expect(isLoopbackHost('http://127.0.0.1:8000/v1')).toBe(true)
    expect(isLoopbackHost('http://host.docker.internal:8000/v1')).toBe(false)
    expect(isLoopbackHost('https://api.openai.com/v1')).toBe(false)
  })
})
