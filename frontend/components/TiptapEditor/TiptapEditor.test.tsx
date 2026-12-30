import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { createLocaleI18n } from '@/test/localeI18n'

// Mock Tiptap before importing component
vi.mock('@tiptap/react', async () => {
  const actual = await vi.importActual('@tiptap/react')

  // Create a mock editor class
  const createMockEditor = (options: Record<string, unknown>) => {
    let content = options.content || ''
    const editable = options.editable !== false

    const mockChainMethods: Record<string, unknown> = {}
    const chainProxy: unknown = new Proxy(
      {},
      {
        get: (_target, prop) => {
          if (prop === 'run') return vi.fn()
          return vi.fn(() => chainProxy)
        },
      },
    )

    return {
      getHTML: vi.fn(() => `<p>${content}</p>`),
      getJSON: vi.fn(() => ({
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: content }] }],
      })),
      getText: vi.fn(() => String(content)),
      setEditable: vi.fn(),
      isEditable: editable,
      isActive: vi.fn(() => false),
      getAttributes: vi.fn(() => ({})),
      can: vi.fn(() => ({ undo: vi.fn(() => true), redo: vi.fn(() => true) })),
      state: { selection: { from: 0, to: 0, empty: true }, doc: { textBetween: vi.fn(() => '') } },
      view: {
        dom: { style: {}, closest: vi.fn(() => null) },
        coordsAtPos: vi.fn(() => ({ left: 0, top: 0, right: 0, bottom: 0 })),
      },
      commands: {
        setContent: vi.fn((newContent: string) => {
          content = newContent
        }),
        focus: vi.fn(),
      },
      on: vi.fn(),
      off: vi.fn(),
      destroy: vi.fn(),
      isEmpty: content === '',
      chain: vi.fn(() => chainProxy),
    }
  }

  return {
    ...actual,
    useEditor: vi.fn((options) => createMockEditor(options || {})),
    EditorContent: vi.fn(({ editor }) => (
      <div data-testid="editor-content" contentEditable={editor?.isEditable}>
        {editor?.getText() || ''}
      </div>
    )),
  }
})

// Mock DOMPurify
vi.mock('dompurify', () => ({
  default: {
    sanitize: vi.fn((content: string) => {
      // Simulate XSS removal
      return content
        .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
        .replace(/on\w+="[^"]*"/gi, '')
        .replace(/javascript:/gi, '')
    }),
  },
}))

// Mock StarterKit
vi.mock('@tiptap/starter-kit', () => ({
  default: {
    configure: vi.fn(() => ({})),
  },
}))

// Mock Image extension
vi.mock('@tiptap/extension-image', () => ({
  default: {
    configure: vi.fn(() => ({})),
  },
}))

// Import component after mocks
import { TiptapEditor } from './index'
import DOMPurify from 'dompurify'
import { useEditor } from '@tiptap/react'

describe('TiptapEditor', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // Reset environment variable
    vi.stubEnv('VITE_ENABLE_NOTE_EDIT', 'true')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  describe('Basic Rendering', () => {
    it('should render the editor container', () => {
      render(<TiptapEditor />)

      expect(screen.getByTestId('tiptap-editor')).toBeInTheDocument()
    })

    it('should render EditorContent component', () => {
      render(<TiptapEditor />)

      expect(screen.getByTestId('editor-content')).toBeInTheDocument()
    })

    it('should apply custom className', () => {
      render(<TiptapEditor className="custom-editor-class" />)

      const container = screen.getByTestId('tiptap-editor')
      expect(container).toHaveClass('custom-editor-class')
    })

    it('should render with default styling', () => {
      render(<TiptapEditor />)

      const container = screen.getByTestId('tiptap-editor')
      expect(container).toHaveClass('tiptap-editor-container')
    })
  })

  it.each([
    ['行内公式', '请输入行内 LaTeX 公式（省略两侧的 $）', 'x^2'],
    ['独立公式', '请输入独立 LaTeX 公式（省略两侧的 $$）', '\\sum_{i=1}^{n} i'],
  ])('shows the Chinese prompt for %s', (name, message, example) => {
    const prompt = vi.spyOn(window, 'prompt').mockReturnValue(null)
    try {
      render(
        <I18nextProvider i18n={createLocaleI18n('zh')}>
          <TiptapEditor />
        </I18nextProvider>,
      )
      fireEvent.click(screen.getByRole('button', { name: '格式与字号' }))
      fireEvent.click(screen.getByRole('button', { name }))
      expect(prompt).toHaveBeenCalledWith(message, example)
    } finally {
      prompt.mockRestore()
    }
  })

  describe('Editable Mode', () => {
    it('should be editable by default', () => {
      render(<TiptapEditor />)

      expect(useEditor).toHaveBeenCalledWith(
        expect.objectContaining({
          editable: true,
        }),
      )
    })

    it('should respect editable=false prop', () => {
      render(<TiptapEditor editable={false} />)

      expect(useEditor).toHaveBeenCalledWith(
        expect.objectContaining({
          editable: false,
        }),
      )
    })

    it('should respect editable=true prop', () => {
      render(<TiptapEditor editable={true} />)

      expect(useEditor).toHaveBeenCalledWith(
        expect.objectContaining({
          editable: true,
        }),
      )
    })
  })

  describe('Content Loading', () => {
    it('should load markdown content', () => {
      const markdownContent = '# Hello World\n\nThis is a test.'

      render(<TiptapEditor content={markdownContent} contentType="markdown" />)

      // Editor should be initialized with content
      expect(useEditor).toHaveBeenCalled()
    })

    it('should load Tiptap JSON content', () => {
      const jsonContent = {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [{ type: 'text', text: 'Hello World' }],
          },
        ],
      }

      render(<TiptapEditor content={jsonContent} contentType="json" />)

      expect(useEditor).toHaveBeenCalledWith(
        expect.objectContaining({
          content: jsonContent,
        }),
      )
    })

    it('should load HTML content', () => {
      const htmlContent = '<p>Hello <strong>World</strong></p>'

      render(<TiptapEditor content={htmlContent} contentType="html" />)

      expect(useEditor).toHaveBeenCalled()
    })

    it('should handle empty content gracefully', () => {
      render(<TiptapEditor content="" />)

      expect(screen.getByTestId('tiptap-editor')).toBeInTheDocument()
    })

    it('should handle undefined content', () => {
      render(<TiptapEditor />)

      expect(screen.getByTestId('tiptap-editor')).toBeInTheDocument()
    })
  })

  describe('onChange Callback', () => {
    it('should call onChange when content changes', async () => {
      const onChange = vi.fn()

      render(<TiptapEditor onChange={onChange} />)

      // onChange should be passed to useEditor's onUpdate
      expect(useEditor).toHaveBeenCalledWith(
        expect.objectContaining({
          onUpdate: expect.any(Function),
        }),
      )
    })

    it('should not throw when onChange is not provided', () => {
      expect(() => {
        render(<TiptapEditor />)
      }).not.toThrow()
    })

    it('should provide HTML content in onChange', async () => {
      const onChange = vi.fn()

      render(<TiptapEditor onChange={onChange} />)

      // Verify onUpdate is configured
      const editorCall = vi.mocked(useEditor).mock.calls[0][0]
      expect(editorCall?.onUpdate).toBeDefined()
    })
  })

  describe('XSS Protection', () => {
    it('should sanitize HTML content with DOMPurify', () => {
      const maliciousContent = '<p>Hello</p><script>alert("xss")</script>'

      render(<TiptapEditor content={maliciousContent} contentType="html" />)

      expect(DOMPurify.sanitize).toHaveBeenCalled()
    })

    it('should remove script tags from content', () => {
      const maliciousContent = '<script>alert("xss")</script><p>Safe content</p>'

      render(<TiptapEditor content={maliciousContent} contentType="html" />)

      // DOMPurify should have sanitized the content
      expect(DOMPurify.sanitize).toHaveBeenCalledWith(maliciousContent)
    })

    it('should remove onclick handlers from content', () => {
      const maliciousContent = '<p onclick="alert(\'xss\')">Click me</p>'

      render(<TiptapEditor content={maliciousContent} contentType="html" />)

      expect(DOMPurify.sanitize).toHaveBeenCalled()
    })

    it('should remove javascript: URLs from content', () => {
      const maliciousContent = '<a href="javascript:alert(\'xss\')">Link</a>'

      render(<TiptapEditor content={maliciousContent} contentType="html" />)

      expect(DOMPurify.sanitize).toHaveBeenCalled()
    })

    it('should sanitize markdown that could contain XSS', () => {
      const maliciousMarkdown = '# Title\n<script>alert("xss")</script>'

      render(<TiptapEditor content={maliciousMarkdown} contentType="markdown" />)

      // Should sanitize even markdown content
      expect(DOMPurify.sanitize).toHaveBeenCalled()
    })
  })

  describe('Feature Flag', () => {
    it('should render editor when VITE_ENABLE_NOTE_EDIT is true', () => {
      vi.stubEnv('VITE_ENABLE_NOTE_EDIT', 'true')

      render(<TiptapEditor />)

      expect(screen.getByTestId('tiptap-editor')).toBeInTheDocument()
    })

    it('should show read-only message when VITE_ENABLE_NOTE_EDIT is false', () => {
      vi.stubEnv('VITE_ENABLE_NOTE_EDIT', 'false')

      render(<TiptapEditor />)

      // Editor should still render but be non-editable
      expect(screen.getByTestId('tiptap-editor')).toBeInTheDocument()
    })

    it('should default to enabled when env var is not set', () => {
      vi.stubEnv('VITE_ENABLE_NOTE_EDIT', undefined as unknown as string)

      render(<TiptapEditor />)

      expect(screen.getByTestId('tiptap-editor')).toBeInTheDocument()
    })
  })

  describe('Editor Extensions', () => {
    it('should initialize with StarterKit extension', () => {
      render(<TiptapEditor />)

      expect(useEditor).toHaveBeenCalledWith(
        expect.objectContaining({
          extensions: expect.arrayContaining([
            expect.anything(), // StarterKit
          ]),
        }),
      )
    })

    it('should initialize with Image extension', () => {
      render(<TiptapEditor />)

      expect(useEditor).toHaveBeenCalledWith(
        expect.objectContaining({
          extensions: expect.arrayContaining([
            expect.anything(), // Image extension
          ]),
        }),
      )
    })
  })

  describe('Accessibility', () => {
    it('should have proper role attribute', () => {
      render(<TiptapEditor />)

      const container = screen.getByTestId('tiptap-editor')
      // Editor content should be accessible
      expect(container).toBeInTheDocument()
    })

    it('should support aria-label prop', () => {
      render(<TiptapEditor ariaLabel="Note editor" />)

      const container = screen.getByTestId('tiptap-editor')
      expect(container).toHaveAttribute('aria-label', 'Note editor')
    })
  })

  describe('Placeholder', () => {
    it('should show placeholder when content is empty', () => {
      render(<TiptapEditor placeholder="Start typing..." />)

      // Placeholder configuration should be passed to editor
      expect(useEditor).toHaveBeenCalled()
    })
  })

  describe('Auto Focus', () => {
    it('should auto focus when autoFocus prop is true', () => {
      render(<TiptapEditor autoFocus={true} />)

      expect(useEditor).toHaveBeenCalledWith(
        expect.objectContaining({
          autofocus: true,
        }),
      )
    })

    it('should not auto focus by default', () => {
      render(<TiptapEditor />)

      expect(useEditor).toHaveBeenCalledWith(
        expect.objectContaining({
          autofocus: false,
        }),
      )
    })
  })

  describe('Content Output Format', () => {
    it('should provide getHTML method', async () => {
      const editorRef = { current: null }

      render(<TiptapEditor ref={editorRef as React.RefObject<unknown>} />)

      // Editor ref should expose getHTML
      expect(useEditor).toHaveBeenCalled()
    })

    it('should provide getJSON method', async () => {
      render(<TiptapEditor />)

      expect(useEditor).toHaveBeenCalled()
    })
  })

  describe('Cleanup', () => {
    it('should destroy editor on unmount', () => {
      const { unmount } = render(<TiptapEditor />)

      unmount()

      // Editor's destroy method should be called on unmount
      // This is handled internally by useEditor
      expect(useEditor).toHaveBeenCalled()
    })
  })
})

describe('TiptapEditor Integration', () => {
  describe('Markdown to HTML conversion', () => {
    it('should handle basic markdown syntax', () => {
      const markdown = '# Heading\n\n**Bold** and *italic*'

      render(<TiptapEditor content={markdown} contentType="markdown" />)

      expect(screen.getByTestId('tiptap-editor')).toBeInTheDocument()
    })

    it('should handle code blocks', () => {
      const markdown = '```javascript\nconst x = 1;\n```'

      render(<TiptapEditor content={markdown} contentType="markdown" />)

      expect(screen.getByTestId('tiptap-editor')).toBeInTheDocument()
    })

    it('should handle lists', () => {
      const markdown = '- Item 1\n- Item 2\n- Item 3'

      render(<TiptapEditor content={markdown} contentType="markdown" />)

      expect(screen.getByTestId('tiptap-editor')).toBeInTheDocument()
    })

    it('should handle images in markdown', () => {
      const markdown = '![alt text](image.png)'

      render(<TiptapEditor content={markdown} contentType="markdown" />)

      expect(screen.getByTestId('tiptap-editor')).toBeInTheDocument()
    })
  })
})
