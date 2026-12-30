import { createOperationClient, type OperationTransport } from '@skiplec/client'
import { API_BASE_URL, authFetch } from './client'

const transport: OperationTransport = (path, init) => authFetch(`${API_BASE_URL}${path}`, init)

export const operations = createOperationClient(transport)
