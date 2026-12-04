// src/features/tools/data-source-tools.test.ts

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  performHealthCheck: vi.fn(),
  getDataSourceById: vi.fn(),
  getDataSourcesBySearchIndexId: vi.fn(),
  createToolsForDataSource: vi.fn(),
  getToolsByDataSourceId: vi.fn(),
  updateTool: vi.fn(),
}));
vi.mock('@/features/data-source/data-source.service', () => ({ performHealthCheck: mocks.performHealthCheck, getDataSourceById: mocks.getDataSourceById }));
vi.mock('@/features/data-source/data-source.repository', () => ({ getDataSourcesBySearchIndexId: mocks.getDataSourcesBySearchIndexId }));
vi.mock('./tools.service', () => ({ createToolsForDataSource: mocks.createToolsForDataSource, getToolsByDataSourceId: mocks.getToolsByDataSourceId, updateTool: mocks.updateTool }));

import { applyResultDisplay, ensureToolsForDataSource, indexDataSourceFor } from './data-source-tools';

const schema = { fields: [{ name: 'title' }] };
const dataSource = { id: 'ds1', name: 'Jackets', slug: 'jackets', type: 'search_index', schema };
const tool = (id: string, operation: string) => ({ id, slug: `jackets-${operation}`, operation, isActive: true });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.performHealthCheck.mockResolvedValue({ status: 'healthy' });
  mocks.getDataSourceById.mockResolvedValue(dataSource);
});

describe('ensureToolsForDataSource', () => {
  it('checks the data source first, then makes the missing tools from the fields it read, and returns those it made and all it has', async () => {
    const order: string[] = [];
    mocks.performHealthCheck.mockImplementation(async () => { order.push('check'); return {}; });
    mocks.getDataSourceById.mockImplementation(async () => { order.push('read'); return dataSource; });
    mocks.createToolsForDataSource.mockImplementation(async () => { order.push('make'); return [tool('t2', 'inspect')]; });
    mocks.getToolsByDataSourceId.mockResolvedValue([tool('t1', 'search'), tool('t2', 'inspect')]);

    const result = await ensureToolsForDataSource('ds1', 'u1');
    expect(order).toEqual(['check', 'read', 'make']);
    expect(mocks.createToolsForDataSource).toHaveBeenCalledWith('ds1', 'Jackets', 'jackets', 'search_index', schema, 'u1');
    expect(result.created.map((t: { id: string }) => t.id)).toEqual(['t2']);
    expect(result.all.map((t: { id: string }) => t.id)).toEqual(['t1', 't2']);
  });

  it('still makes the tools when the check fails, with the fields it has', async () => {
    mocks.performHealthCheck.mockRejectedValue(new Error('engine down'));
    mocks.createToolsForDataSource.mockResolvedValue([]);
    mocks.getToolsByDataSourceId.mockResolvedValue([tool('t1', 'search')]);
    const result = await ensureToolsForDataSource('ds1', 'u1');
    expect(mocks.createToolsForDataSource).toHaveBeenCalledOnce();
    expect(result).toEqual({ created: [], all: [tool('t1', 'search')] });
  });

  it('says so when the data source is not there', async () => {
    mocks.getDataSourceById.mockResolvedValue(null);
    await expect(ensureToolsForDataSource('gone', 'u1')).rejects.toThrow('Data source "gone" not found');
    expect(mocks.createToolsForDataSource).not.toHaveBeenCalled();
  });
});

describe('indexDataSourceFor', () => {
  it('is the first active data source of the index that is not part of the built-in help, or null', async () => {
    mocks.getDataSourcesBySearchIndexId.mockResolvedValue([{ id: 'a', isActive: false, isBuiltIn: false }, { id: 'b', isActive: true, isBuiltIn: true }, { id: 'c', isActive: true, isBuiltIn: false }]);
    expect((await indexDataSourceFor('i1'))?.id).toBe('c');
    mocks.getDataSourcesBySearchIndexId.mockResolvedValue([{ id: 'b', isActive: true, isBuiltIn: true }]);
    expect(await indexDataSourceFor('i1')).toBeNull();
  });
});

describe('applyResultDisplay', () => {
  const display = { fields: [{ source: 'title', role: 'title' as const }] };

  it('sets the display on the search and find-record tools only, and returns the tools as they are afterwards', async () => {
    const all = [tool('t1', 'search'), tool('t2', 'inspect'), tool('t3', 'lookup'), tool('t4', 'enumerate')];
    mocks.getToolsByDataSourceId.mockResolvedValue(['after']);
    expect(await applyResultDisplay('ds1', all as never, display, 'u1')).toEqual(['after']);
    expect(mocks.updateTool.mock.calls.map(([id]: [string]) => id)).toEqual(['t1', 't3']);
    expect(mocks.updateTool).toHaveBeenCalledWith('t1', { displayConfig: display }, 'u1');
  });

  it('changes nothing and reads nothing when no tool returns results', async () => {
    const only = [tool('t2', 'inspect')];
    expect(await applyResultDisplay('ds1', only as never, display, 'u1')).toBe(only);
    expect(mocks.updateTool).not.toHaveBeenCalled();
    expect(mocks.getToolsByDataSourceId).not.toHaveBeenCalled();
  });
});
