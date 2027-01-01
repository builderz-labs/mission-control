import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { apiFetch } from '@/lib/api-client'
import { ProjectKnowledge } from './project-knowledge'

vi.mock('@/lib/api-client', () => ({ apiFetch: vi.fn() }))
const fetchMock = vi.mocked(apiFetch)
const entry = {
  id: 'item', version: 1, projectId: 1, title: 'Release notes', kind: 'decision',
  body: '<em>Plain text</em>', source: null, reviewedAt: null, author: 'Editor', createdAt: 123,
}

beforeEach(() => {
  fetchMock.mockReset().mockResolvedValueOnce({ projects: [
    { id: 1, name: 'Alpha', status: 'active' }, { id: 2, name: 'Beta', status: 'archived' },
  ] })
})

it('renders inert text and clears project history immediately on switching projects', async () => {
  fetchMock.mockResolvedValueOnce({ entries: [entry] }).mockResolvedValueOnce({ entries: [entry] })
    .mockResolvedValueOnce({ entries: [{ ...entry, projectId: 2, title: 'Archived note', body: 'Beta only' }] })
  render(<ProjectKnowledge canEdit />)
  const project = await screen.findByLabelText('Project')
  fireEvent.change(project, { target: { value: '1' } })
  expect(await screen.findByText('<em>Plain text</em>')).toBeInTheDocument()
  expect(screen.getByText('Source · Unknown')).toBeInTheDocument()
  fireEvent.click(screen.getByText('Version history'))
  expect(await screen.findByText(/v1 · decision/)).toBeInTheDocument()
  fireEvent.change(project, { target: { value: '2' } })
  expect(screen.queryByText('Release notes')).toBeNull()
  expect(await screen.findByText('Beta only')).toBeInTheDocument()
  expect(screen.queryByText('Edit')).toBeNull()
  expect(screen.queryByText('Mark reviewed')).toBeNull()
  fireEvent.click(screen.getByText('Delete'))
  fireEvent.click(screen.getByText('Cancel'))
  expect(fetchMock).toHaveBeenCalledTimes(4)
})

it('keeps unsaved text on failure and sends the selected project and version only', async () => {
  fetchMock.mockResolvedValueOnce({ entries: [entry] }).mockRejectedValueOnce(new Error('Refresh before continuing.'))
  render(<ProjectKnowledge canEdit />)
  fireEvent.change(await screen.findByLabelText('Project'), { target: { value: '1' } })
  fireEvent.click(await screen.findByText('Edit'))
  fireEvent.change(screen.getByLabelText('Details'), { target: { value: 'Changed' } })
  fireEvent.click(screen.getByText('Save for review'))
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Refresh before continuing.'))
  expect(screen.getByLabelText('Details')).toHaveValue('Changed')
  expect(JSON.parse(String(fetchMock.mock.calls[2][1]?.body))).toEqual({
    action: 'edit', projectId: 1, id: 'item', version: 1, title: entry.title, body: 'Changed', source: '', kind: 'decision',
  })
})

it('offers read-only history to viewers', async () => {
  fetchMock.mockResolvedValueOnce({ entries: [entry] })
  render(<ProjectKnowledge canEdit={false} />)
  fireEvent.change(await screen.findByLabelText('Project'), { target: { value: '1' } })
  expect(await screen.findByText('Version history')).toBeInTheDocument()
  expect(screen.queryByText('Delete')).toBeNull()
  expect(screen.queryByText('Mark reviewed')).toBeNull()
  expect(screen.queryByText('New entry')).toBeNull()
})
