import { render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { AdminMaterials } from './AdminMaterials'

vi.mock('react-i18next', async () => (await import('@/test/localeI18n')).keyLabelMock)

it('lists uploads and leaves out files the pipeline wrote', () => {
  const names = ['lecture.pdf', 'lecture.wav', '.artifacts/blobs/1a/1a01', 'note_parts/outline.json', 'pdf_manifest.json']
  const materials = names.map((name) => ({ name, size: 10, last_modified: '', url: null }))
  render(<AdminMaterials materials={materials} loading={false} />)
  expect(screen.getAllByRole('listitem')).toHaveLength(2)
  expect(screen.getByRole('button', { name: /lecture\.pdf/ })).toBeInTheDocument()
})
