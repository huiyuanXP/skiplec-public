import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { endpointSignature } from '../lib/endpointState'
import { captureError } from '../lib/errors'
import { announceModelConfigChange, onModelConfigChange } from '../lib/modelConfigSync'
import { apiService } from '../services/api'
import { ApiError } from '../services/api/client'
import { useEndpointConfig } from './EndpointConfigContext'
import type { AgentProvider, AgentProviderUpdateRequest, Profile, ProfileInput } from '../services/api'

export interface ProfilesContextType {
  providers: AgentProvider[]
  profiles: Profile[]
  loading: boolean
  error: string | null
  refresh: () => Promise<void>
  saveProfile: (profileId: string | null, input: ProfileInput) => Promise<Profile>
  deleteProfile: (profileId: string) => Promise<void>
  updateProvider: (providerId: string, update: AgentProviderUpdateRequest) => Promise<AgentProvider>
}

const ProfilesContext = createContext<ProfilesContextType | undefined>(undefined)

/** Context value, or undefined outside ProfilesProvider (readers show Provider names from the catalog when available). */
export function useOptionalProfiles(): ProfilesContextType | undefined {
  return useContext(ProfilesContext)
}

export function useProfiles(): ProfilesContextType {
  const context = useContext(ProfilesContext)
  if (!context) {
    throw new Error('useProfiles must be used within a ProfilesProvider')
  }
  return context
}

function sortProfiles(profiles: Profile[]): Profile[] {
  return [...profiles].sort(
    (left, right) => left.name.localeCompare(right.name) || left.profile_id.localeCompare(right.profile_id),
  )
}

function isNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.statusCode === 404
}

/** Agent Providers and profiles for the Models settings cards; reloads when the endpoints behind `pi` change. */
export function ProfilesProvider({ children }: { children: ReactNode }): JSX.Element {
  const [providers, setProviders] = useState<AgentProvider[]>([])
  const [profiles, setProfiles] = useState<Profile[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const requestRef = useRef(0)
  const pendingRef = useRef(false)
  const loadedRef = useRef(false)
  const ownChangeRef = useRef(false)
  const signature = endpointSignature(useEndpointConfig().endpoints)

  const refresh = useCallback(async (): Promise<void> => {
    const request = ++requestRef.current
    pendingRef.current = true
    if (!loadedRef.current) setLoading(true)
    try {
      const [providerResponse, profileResponse] = await Promise.all([
        apiService.getAgentProviders(),
        apiService.getProfiles(),
      ])
      if (request !== requestRef.current) return
      setProviders(providerResponse.providers)
      setProfiles(sortProfiles(profileResponse.profiles))
      setError(null)
      loadedRef.current = true
    } catch (loadError: unknown) {
      if (request !== requestRef.current) return
      setError(captureError(loadError, 'agent-profiles-load'))
    } finally {
      if (request === requestRef.current) {
        pendingRef.current = false
        setLoading(false)
      }
    }
  }, [])

  // A list requested before a change may lack it, and still carries the new endpoints' models.
  const restartPendingRefresh = useCallback((): void => {
    if (pendingRef.current) void refresh()
  }, [refresh])

  useEffect(() => {
    void refresh()
    return () => {
      requestRef.current += 1
      pendingRef.current = false
    }
  }, [refresh, signature])

  useEffect(() => {
    return onModelConfigChange(() => {
      if (!ownChangeRef.current) void refresh()
    })
  }, [refresh])

  // The caller applies its own saved value, so this tab's listener skips the reload.
  const announceOwnChange = useCallback((): void => {
    ownChangeRef.current = true
    announceModelConfigChange()
    ownChangeRef.current = false
  }, [])

  const saveProfile = useCallback(
    async (profileId: string | null, input: ProfileInput): Promise<Profile> => {
      let saved: Profile
      try {
        saved = profileId ? await apiService.updateProfile(profileId, input) : await apiService.createProfile(input)
      } catch (saveError: unknown) {
        if (profileId && isNotFound(saveError)) {
          restartPendingRefresh()
          setProfiles((current) => current.filter((profile) => profile.profile_id !== profileId))
        }
        throw saveError
      }
      announceOwnChange()
      restartPendingRefresh()
      setProfiles((current) =>
        sortProfiles([...current.filter((profile) => profile.profile_id !== saved.profile_id), saved]),
      )
      return saved
    },
    [announceOwnChange, restartPendingRefresh],
  )

  const deleteProfile = useCallback(
    async (profileId: string): Promise<void> => {
      try {
        await apiService.deleteProfile(profileId)
      } catch (deleteError: unknown) {
        if (isNotFound(deleteError)) {
          restartPendingRefresh()
          setProfiles((current) => current.filter((profile) => profile.profile_id !== profileId))
        }
        throw deleteError
      }
      announceOwnChange()
      restartPendingRefresh()
      setProfiles((current) => current.filter((profile) => profile.profile_id !== profileId))
    },
    [announceOwnChange, restartPendingRefresh],
  )

  const updateProvider = useCallback(
    async (providerId: string, update: AgentProviderUpdateRequest): Promise<AgentProvider> => {
      const saved = await apiService.updateAgentProvider(providerId, update)
      announceOwnChange()
      restartPendingRefresh()
      setProviders((current) =>
        current.map((provider) => (provider.provider_id === saved.provider_id ? saved : provider)),
      )
      return saved
    },
    [announceOwnChange, restartPendingRefresh],
  )

  const value = useMemo<ProfilesContextType>(
    () => ({ providers, profiles, loading, error, refresh, saveProfile, deleteProfile, updateProvider }),
    [providers, profiles, loading, error, refresh, saveProfile, deleteProfile, updateProvider],
  )

  return <ProfilesContext.Provider value={value}>{children}</ProfilesContext.Provider>
}
