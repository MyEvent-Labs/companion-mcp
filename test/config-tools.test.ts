import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MockCompanion } from './mock-companion.js';
import { MockTrpc } from './mock-trpc.js';
import { startHarness, testAllowlist, textOf, type Harness } from './helpers.js';

const http = new MockCompanion();
const trpc = new MockTrpc();
let h: Harness;

beforeAll(async () => {
  await http.start();
  await trpc.start();
});
afterAll(async () => {
  await trpc.stop();
  await http.stop();
});
beforeEach(() => {
  trpc.reset();
});
afterEach(async () => {
  await h.close();
});

const low = { page: 1, row: 0, column: 0 };
// conn1 exists in the mock; nope is allowlisted but unknown to Companion.
const editAllowlist = { ...testAllowlist, connections: ['conn1', 'nope'] };
const high = { page: 1, row: 3, column: 7 };
const mutations = (): string[] =>
  trpc.calls.filter((c) => c.method === 'mutation').map((c) => c.path);

describe('config tools refuse unless both flags are on', () => {
  it('writes on, config edits off: every config tool refuses, nothing reaches tRPC', async () => {
    h = await startHarness(http, { allowWrites: true, allowConfigEdits: false, trpc });
    const calls: [string, Record<string, unknown>][] = [
      ['get_button', low],
      ['create_button', { ...low, dry_run: false, confirm: true }],
      ['delete_button', { ...low, dry_run: false, confirm: true }],
      [
        'update_button',
        {
          ...low,
          operations: [{ op: 'add_action', connection_id: 'conn1', action_id: 'x' }],
          dry_run: false,
        },
      ],
      ['create_page', { as_page_number: 2, names: ['New'], dry_run: false, confirm: true }],
    ];
    for (const [tool, args] of calls) {
      const r = await h.call(tool, args);
      expect(r.isError, tool).toBe(true);
      expect(textOf(r), tool).toMatch(/CONFIG_EDITS|config edits/);
    }
    expect(trpc.calls).toHaveLength(0);
  });

  it('config edits on but writes off still refuses writes', async () => {
    h = await startHarness(http, { allowWrites: false, allowConfigEdits: true, trpc });
    const r = await h.call('create_button', { ...low, dry_run: false, confirm: true });
    expect(textOf(r)).toMatch(/config edits are disabled/);
    expect(trpc.calls).toHaveLength(0);
  });
});

describe('get_button', () => {
  beforeEach(async () => {
    h = await startHarness(http, { allowWrites: true, allowConfigEdits: true, trpc });
  });
  it('reports an empty slot and a configured button', async () => {
    const empty = await h.call('get_button', low);
    expect(empty.structuredContent).toMatchObject({ found: false });
    const id = trpc.addButton(1, 0, 0);
    const r = await h.call('get_button', low);
    expect(r.structuredContent).toMatchObject({
      found: true,
      controlId: id,
      type: 'button-layered',
    });
    expect(textOf(r)).toMatch(/0 actions, 0 feedbacks/);
    expect(JSON.stringify(h.logger.entries)).not.toContain('button-layered');
  });
  it('fails closed on an unexpected snapshot shape, error, garbage, hang, closed', async () => {
    trpc.addButton(1, 0, 0);
    for (const [mode, re] of [
      ['badshape', /unexpected shape/],
      ['error', /rejected pages.watch: boom/],
      ['garbage', /not JSON/],
      ['hang', /did not respond/],
      ['closed', /closed early|connection failed/],
    ] as const) {
      trpc.mode = mode;
      const r = await h.call('get_button', low);
      expect(r.isError, mode).toBe(true);
      expect(textOf(r), mode).toMatch(re);
    }
  });
  it('works for any page/row/column on the allowlist or not (read only)', async () => {
    const r = await h.call('get_button', { page: 1, row: 2, column: 2 });
    expect(r.structuredContent).toMatchObject({ found: false });
  });
});

describe('create_button and delete_button', () => {
  beforeEach(async () => {
    h = await startHarness(http, { allowWrites: true, allowConfigEdits: true, trpc });
  });
  it('always need confirm, dry run by default, allowlist enforced', async () => {
    const dry = await h.call('create_button', { ...low, confirm: true });
    expect(textOf(dry)).toMatch(/DRY RUN/);
    const noConfirm = await h.call('create_button', { ...low, dry_run: false });
    expect(textOf(noConfirm)).toMatch(/requires confirm/);
    const off = await h.call('create_button', {
      page: 2,
      row: 0,
      column: 0,
      dry_run: false,
      confirm: true,
    });
    expect(textOf(off)).toMatch(/not on the allowlist/);
    const delNoConfirm = await h.call('delete_button', { ...low, dry_run: false });
    expect(textOf(delNoConfirm)).toMatch(/requires confirm/);
    expect(mutations()).toEqual([]);
  });
  it('creates with newType button-layered, then deletes', async () => {
    const c = await h.call('create_button', { ...low, dry_run: false, confirm: true });
    expect(c.isError).toBeFalsy();
    expect(c.structuredContent).toMatchObject({ sent: true, controlId: 'ctl1' });
    expect(trpc.calls.find((x) => x.path === 'controls.resetControl')?.input).toEqual({
      location: { pageNumber: 1, row: 0, column: 0 },
      newType: 'button-layered',
    });
    await new Promise((resolve) => setTimeout(resolve, 2100));
    const d = await h.call('delete_button', { ...low, dry_run: false, confirm: true });
    expect(d.isError).toBeFalsy();
    expect(trpc.controls.size).toBe(0);
    expect(trpc.calls.filter((x) => x.path === 'controls.resetControl')[1]?.input).toEqual({
      location: { pageNumber: 1, row: 0, column: 0 },
    });
    expect(h.logger.entries.filter((e) => e.outcome === 'attempt')).toHaveLength(2);
  });
  it('one attempt on a tRPC error, reported as unknown outcome', async () => {
    trpc.mode = 'error';
    const r = await h.call('create_button', { ...high, dry_run: false, confirm: true });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/boom.*Outcome unknown/);
    expect(mutations()).toEqual(['controls.resetControl']);
  });
});

describe('update_button', () => {
  beforeEach(async () => {
    h = await startHarness(http, {
      allowWrites: true,
      allowConfigEdits: true,
      trpc,
      allowlist: editAllowlist,
    });
    trpc.addButton(1, 0, 0);
  });
  it('adds an action with options, a feedback, updates options, removes', async () => {
    const r = await h.call('update_button', {
      ...low,
      operations: [
        { op: 'add_action', connection_id: 'conn1', action_id: 'program', options: { input: 1 } },
        { op: 'add_feedback', connection_id: 'conn1', feedback_id: 'tally', options: { input: 1 } },
      ],
      dry_run: false,
      confirm: true,
    });
    expect(r.isError).toBeFalsy();
    expect(textOf(r)).toMatch(/2 of 2 operations applied/);
    const ctl = trpc.controls.get('ctl1');
    expect(ctl?.steps['0']?.action_sets.down).toHaveLength(1);
    expect(ctl?.steps['0']?.action_sets.down?.[0]?.options).toEqual({ input: 1 });
    expect(ctl?.feedbacks).toHaveLength(1);
    const actionId = ctl?.steps['0']?.action_sets.down?.[0]?.id ?? '';
    const feedbackId = ctl?.feedbacks[0]?.id ?? '';
    expect(mutations()).toEqual([
      'controls.entities.add',
      'controls.entities.setOption',
      'controls.entities.add',
      'controls.entities.setOption',
    ]);

    await new Promise((resolve) => setTimeout(resolve, 2100));
    const g = await h.call('get_button', low);
    expect(g.structuredContent).toMatchObject({
      steps: { '0': { down: [{ id: actionId, kind: 'action', definitionId: 'program' }] } },
      feedbacks: [{ id: feedbackId, kind: 'feedback' }],
    });

    const noConfirm = await h.call('update_button', {
      ...low,
      operations: [{ op: 'remove_entity', entity_id: actionId }],
      dry_run: false,
    });
    expect(textOf(noConfirm)).toMatch(/destructive.*requires confirm/);

    const r2 = await h.call('update_button', {
      ...low,
      operations: [
        { op: 'set_options', entity_id: feedbackId, options: { input: 2 } },
        { op: 'remove_entity', entity_id: actionId },
      ],
      dry_run: false,
      confirm: true,
    });
    expect(r2.isError).toBeFalsy();
    expect(ctl?.feedbacks[0]?.options).toEqual({ input: 2 });
    expect(ctl?.steps['0']?.action_sets.down).toHaveLength(0);
  });
  it('stops at the first failing operation and reports it', async () => {
    const r = await h.call('update_button', {
      ...low,
      operations: [
        { op: 'add_action', connection_id: 'nope', action_id: 'x' },
        { op: 'add_action', connection_id: 'conn1', action_id: 'y' },
      ],
      dry_run: false,
      confirm: true,
    });
    expect(textOf(r)).toMatch(/0 of 2 operations applied at 1\/0\/0, stopped/);
    expect(r.structuredContent).toMatchObject({
      results: [{ op: 'add_action', ok: false }],
    });
    expect(mutations()).toEqual(['controls.entities.add']);
  });
  it('unknown entity id, empty slot, bad op, dry run default', async () => {
    const unknown = await h.call('update_button', {
      ...low,
      operations: [{ op: 'set_options', entity_id: 'ghost', options: { a: 1 } }],
      dry_run: false,
      confirm: true,
    });
    expect(unknown.isError).toBe(true);
    expect(r2text(unknown)).toMatch(/entity ghost: entity not found on this button/);
    expect(mutations()).toEqual([]);
    const bad = await h.call('update_button', {
      ...low,
      operations: [{ op: 'explode' }],
      dry_run: false,
    });
    expect(bad.isError).toBe(true);
    const dry = await h.call('update_button', {
      ...low,
      operations: [{ op: 'add_action', connection_id: 'conn1', action_id: 'y' }],
      confirm: true,
    });
    expect(textOf(dry)).toMatch(/DRY RUN.*add_action/);
    trpc.reset();
    await new Promise((resolve) => setTimeout(resolve, 2100));
    const empty = await h.call('update_button', {
      ...low,
      operations: [{ op: 'add_action', connection_id: 'conn1', action_id: 'y' }],
      dry_run: false,
      confirm: true,
    });
    expect(textOf(empty)).toMatch(/no button at 1\/0\/0/);
    expect(mutations()).toEqual([]);
  });
  it('refuses add_action and add_feedback from connections not on the allowlist', async () => {
    for (const operations of [
      [{ op: 'add_action', connection_id: 'other', action_id: 'program' }],
      [{ op: 'add_feedback', connection_id: 'other', feedback_id: 'tally' }],
      [
        { op: 'add_action', connection_id: 'conn1', action_id: 'program' },
        { op: 'add_action', connection_id: 'other', action_id: 'program' },
      ],
    ]) {
      for (const dry_run of [true, false]) {
        const r = await h.call('update_button', { ...low, operations, dry_run, confirm: true });
        expect(r.isError).toBe(true);
        expect(textOf(r)).toMatch(/connection "other" is not on the allowlist/);
      }
    }
    expect(mutations()).toEqual([]);
  });
  it('refuses Companion internal actions (press another button) unless listed', async () => {
    trpc.knownConnections.add('internal');
    try {
      const op = {
        op: 'add_action',
        connection_id: 'internal',
        action_id: 'button_pressrelease',
        options: { location_target: 'text', location_text: '1/3/7' },
      };
      const r = await h.call('update_button', {
        ...low,
        operations: [op],
        dry_run: false,
        confirm: true,
      });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toMatch(/connection "internal" \(Companion built-in actions/);
      expect(mutations()).toEqual([]);
      await h.close();

      h = await startHarness(http, {
        allowWrites: true,
        allowConfigEdits: true,
        trpc,
        allowlist: { ...editAllowlist, connections: ['conn1', 'internal'] },
      });
      const listed = await h.call('update_button', {
        ...low,
        operations: [op],
        dry_run: false,
        confirm: true,
      });
      expect(listed.isError, textOf(listed)).toBeFalsy();
      expect(textOf(listed)).toMatch(/1 of 1 operations applied/);
    } finally {
      trpc.knownConnections.delete('internal');
    }
  });
  it('treats add and set_options as high risk, even on a low-risk button', async () => {
    for (const operations of [
      [{ op: 'add_action', connection_id: 'conn1', action_id: 'program' }],
      [{ op: 'add_feedback', connection_id: 'conn1', feedback_id: 'tally' }],
      [{ op: 'set_options', entity_id: 'ent1', options: { input: 2 } }],
    ]) {
      const r = await h.call('update_button', { ...low, operations, dry_run: false });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toMatch(/editing actions or feedbacks on "Cam 1" is high risk.*confirm/);
    }
    expect(trpc.calls).toHaveLength(0);
  });
  it('refuses set_options on an unlisted connection entity before any op', async () => {
    trpc.controls.get('ctl1')?.steps['0']?.action_sets.down?.push({
      id: 'entInternal',
      type: 'action',
      connectionId: 'internal',
      definitionId: 'button_pressrelease',
      options: {},
    });
    const r = await h.call('update_button', {
      ...low,
      operations: [
        { op: 'add_action', connection_id: 'conn1', action_id: 'program' },
        { op: 'set_options', entity_id: 'entInternal', options: { location_text: '1/3/7' } },
      ],
      dry_run: false,
      confirm: true,
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/entity entInternal: connection "internal".*not on the allowlist/);
    expect(mutations()).toEqual([]);
    expect(trpc.controls.get('ctl1')?.steps['0']?.action_sets.down).toHaveLength(1);
  });
  describe('nested entities', () => {
    const group = () => ({
      id: 'entGroup',
      type: 'action' as const,
      connectionId: 'conn1',
      definitionId: 'action_group',
      options: {},
      children: {
        default: [
          {
            id: 'entMid',
            type: 'action' as const,
            connectionId: 'conn1',
            definitionId: 'action_group',
            options: {},
            children: {
              default: [
                {
                  id: 'entNested',
                  type: 'action' as const,
                  connectionId: 'internal',
                  definitionId: 'button_pressrelease',
                  options: {},
                },
              ],
            },
          },
        ],
      },
    });
    const nested = () =>
      trpc.controls.get('ctl1')?.steps['0']?.action_sets.down?.[0]?.children?.default?.[0]?.children
        ?.default?.[0];
    const setNested = {
      ...low,
      operations: [
        { op: 'set_options', entity_id: 'entNested', options: { location_text: '1/3/7' } },
      ],
      dry_run: false,
      confirm: true,
    };
    beforeEach(() => {
      trpc.controls.get('ctl1')?.steps['0']?.action_sets.down?.push(group());
    });
    it('get_button shows child entities', async () => {
      const r = await h.call('get_button', low);
      expect(r.structuredContent).toMatchObject({
        steps: {
          '0': {
            down: [
              {
                id: 'entGroup',
                children: {
                  default: [{ id: 'entMid', children: { default: [{ id: 'entNested' }] } }],
                },
              },
            ],
          },
        },
      });
    });
    it('accepts many top-level entities that have children', async () => {
      const down = trpc.controls.get('ctl1')?.steps['0']?.action_sets.down;
      for (let n = 0; n < 12; n++) {
        down?.push({ ...group(), id: `entMany${String(n)}` });
      }
      const r = await h.call('get_button', low);
      expect(r.isError, textOf(r)).toBeFalsy();
    });
    it('refuses set_options on a nested entity of an unlisted connection', async () => {
      const r = await h.call('update_button', setNested);
      expect(r.isError).toBe(true);
      expect(textOf(r)).toMatch(/entity entNested: connection "internal".*not on the allowlist/);
      expect(mutations()).toEqual([]);
      expect(nested()?.options).toEqual({});
    });
    it('allows set_options on a nested entity of a listed connection', async () => {
      await h.close();
      h = await startHarness(http, {
        allowWrites: true,
        allowConfigEdits: true,
        trpc,
        allowlist: { ...editAllowlist, connections: ['conn1', 'internal'] },
      });
      const r = await h.call('update_button', setNested);
      expect(r.isError, textOf(r)).toBeFalsy();
      expect(textOf(r)).toMatch(/1 of 1 operations applied/);
      expect(trpc.calls.find((c) => c.path === 'controls.entities.setOption')?.input).toMatchObject(
        { entityLocation: { stepId: '0', setId: 'down' }, entityId: 'entNested' },
      );
      expect(nested()?.options).toEqual({ location_text: '1/3/7' });
    });
    it('refuses an entity id that is not on the button at any depth', async () => {
      const r = await h.call('update_button', {
        ...setNested,
        operations: [
          { op: 'add_action', connection_id: 'conn1', action_id: 'program' },
          { op: 'set_options', entity_id: 'entMissing', options: { a: 1 } },
        ],
      });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toMatch(/entity entMissing: entity not found on this button/);
      expect(mutations()).toEqual([]);
    });
    it('fails closed on a malformed or too deeply nested child entity', async () => {
      const down = trpc.controls.get('ctl1')?.steps['0']?.action_sets.down;
      const bad = { ...group(), children: { default: [{ id: 'x' }] } };
      down?.splice(0, down.length, bad as unknown as ReturnType<typeof group>);
      const malformed = await h.call('get_button', low);
      expect(malformed.isError).toBe(true);
      expect(textOf(malformed)).toMatch(/unexpected shape/);

      let deep: ReturnType<typeof group> = group();
      for (let n = 0; n < 10; n++) {
        deep = {
          ...group(),
          id: `entDeep${String(n)}`,
          children: { default: [deep] },
        };
      }
      down?.splice(0, down.length, deep);
      const tooDeep = await h.call('get_button', low);
      expect(tooDeep.isError).toBe(true);
      expect(textOf(tooDeep)).toMatch(/nested too deeply/);
    });
  });
});

function r2text(r: Parameters<typeof textOf>[0]): string {
  return textOf(r);
}

describe('create_page', () => {
  it('needs pages_create, confirm, dry run default; inserts and reports total', async () => {
    h = await startHarness(http, {
      allowWrites: true,
      allowConfigEdits: true,
      trpc,
      allowlist: { ...testAllowlist, pages_create: false },
    });
    const off = await h.call('create_page', {
      as_page_number: 2,
      names: ['A'],
      dry_run: false,
      confirm: true,
    });
    expect(textOf(off)).toMatch(/pages_create/);
    await h.close();

    h = await startHarness(http, { allowWrites: true, allowConfigEdits: true, trpc });
    const noConfirm = await h.call('create_page', {
      as_page_number: 2,
      names: ['A'],
      dry_run: false,
    });
    expect(textOf(noConfirm)).toMatch(/requires confirm/);
    const dry = await h.call('create_page', { as_page_number: 2, names: ['A'], confirm: true });
    expect(textOf(dry)).toMatch(/DRY RUN/);
    expect(mutations()).toEqual([]);
    const r = await h.call('create_page', {
      as_page_number: 2,
      names: ['Cams', 'Audio'],
      dry_run: false,
      confirm: true,
    });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ totalPages: 3 });
    expect(trpc.pages.map((p) => p.name)).toEqual(['Page 1', 'Cams', 'Audio']);
    expect(trpc.calls.find((c) => c.path === 'pages.insert')?.input).toEqual({
      asPageNumber: 2,
      pageNames: ['Cams', 'Audio'],
    });
    const tooMany = await h.call('create_page', {
      as_page_number: 1,
      names: Array.from({ length: 11 }, () => 'x'),
      dry_run: false,
      confirm: true,
    });
    expect(tooMany.isError).toBe(true);
  });
});
