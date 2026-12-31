import { useState } from 'react'
import ReactDOM from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { ChatHeader } from '../frontend/components/ChatInterface/ChatHeader'
import { UserModelSelector } from '../frontend/components/UserModelSelector'
import { AuthProvider } from '../frontend/contexts/AuthContext'
import { EndpointConfigProvider } from '../frontend/contexts/EndpointConfigContext'
import { ModelCatalogProvider } from '../frontend/contexts/ModelCatalogContext'
import '../frontend/i18n'
import '../frontend/index.css'

// Browser fixture entrypoints intentionally keep their one-off component and mount together.
// eslint-disable-next-line react-refresh/only-export-components
function ChatModelSelectorSmoke(): JSX.Element {
  const [selectedModel, setSelectedModel] = useState('model-a')
  const [selectedProvider, setSelectedProvider] = useState('configured-provider')

  return (
    <MemoryRouter>
      <AuthProvider>
        <EndpointConfigProvider>
          <ModelCatalogProvider>
            <main className="flex h-[360px] w-[520px] flex-col bg-background text-foreground">
              <ChatHeader
                sessions={[]}
                activeSessionId={null}
                onSelectSession={() => undefined}
                onNewChat={() => undefined}
                onRenameSession={() => undefined}
                onDeleteSession={() => undefined}
              />
              <div className="border-t border-border p-3">
                <UserModelSelector
                  purpose="chat"
                  selectedModel={selectedModel}
                  selectedProvider={selectedProvider}
                  onModelSelect={(modelId, provider) => {
                    setSelectedModel(modelId)
                    setSelectedProvider(provider)
                  }}
                  variant="composer"
                />
              </div>
            </main>
          </ModelCatalogProvider>
        </EndpointConfigProvider>
      </AuthProvider>
    </MemoryRouter>
  )
}

const root = document.getElementById('root')
if (!root) throw new Error('Chat model selector smoke root is missing')

ReactDOM.createRoot(root).render(<ChatModelSelectorSmoke />)
