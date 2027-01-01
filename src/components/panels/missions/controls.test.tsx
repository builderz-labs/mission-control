import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { Dependencies } from './dependencies'
import { Editor } from './editor'
import type { Mission } from '@/lib/missions/plan'

afterEach(cleanup)
const project = { id: 1, name: 'Sample' }
const agent = { id: 2, name: 'Reviewer' }
it('proposes editable steps locally and saves only a draft', () => {
  const save = vi.fn()
  render(<Editor data={{ workspace_id: 1, canEdit: true, agents: [agent], projects: [project], missions: [] }}
    save={save} cancel={vi.fn()} />)
  fireEvent.change(screen.getByLabelText('Goal'), { target: { value: 'Verify sample' } })
  fireEvent.click(screen.getByText('Propose steps from template'))
  expect(save).not.toHaveBeenCalled()
  fireEvent.change(screen.getAllByLabelText('Proposed agent')[1], { target: { value: '2' } })
  fireEvent.click(screen.getAllByLabelText('Step 1')[0])
  fireEvent.click(screen.getByText('Save draft'))
  expect(save).toHaveBeenCalledWith(expect.objectContaining({
    action: 'create', plan: expect.objectContaining({ budgetUsd: null, steps: [
      expect.anything(), { title: 'Verify sample', agent, after: [] }, expect.anything(),
    ] }),
  }))
})

it('keeps selection, handoffs and live task status across diagram and list', () => {
  const mission: Mission = {
    id: 1, version: 1, revision: 3, goal: 'Review', completed: 0, total: 2,
    approved_by: 'Tester', approved_at: 1, updated_at: 2, status: 'active',
    plan: { goal: 'Review', project, budgetUsd: null, steps: [
      { title: 'Prepare', agent: null, after: [] }, { title: 'Check', agent, after: [0] },
    ] },
    tasks: [{ step_index: 0, task_id: 9, assigned_to: 'Writer', status: 'in_progress' }],
  }
  const { rerender } = render(<Dependencies mission={mission} />)
  const check = screen.getByRole('button', { name: /Check/ })
  check.focus()
  expect(check).toHaveFocus()
  fireEvent.click(check)
  expect(screen.getByText(/Writer → Reviewer/)).toBeInTheDocument()
  fireEvent.click(screen.getByText('Show list'))
  expect(screen.getByText('After steps 1')).toBeInTheDocument()
  rerender(<Dependencies mission={{ ...mission, tasks: [{ ...mission.tasks[0], status: 'done' }] }} />)
  expect(screen.getByRole('button', { name: /Check.*No prerequisites left/ })).toHaveAttribute('aria-pressed', 'true')
})
