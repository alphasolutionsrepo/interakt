// app/account/ai-apps/upload/[token]/page.test.ts

/** The upload link page in each state: one message for a link that does not work, whatever the reason. */

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import UploadLinkPage from './page';

import { ApiError } from '@/shared/api/api-error';

const state = vi.hoisted(() => ({ link: {} as Record<string, unknown>, upload: {} as Record<string, unknown> }));
vi.mock('@tanstack/react-query', () => ({ useQuery: () => state.link, useMutation: () => state.upload }));
vi.mock('next/navigation', () => ({ useParams: () => ({ token: 'secret' }) }));

const render = () => renderToStaticMarkup(createElement(UploadLinkPage));
const ready = { isLoading: false, isError: false, data: { indexName: 'Shop', appName: 'Claude', maxBytes: 10 * 1024 * 1024, maxDocuments: 10000 } };
const idle = { isPending: false, isError: false, isSuccess: false, mutate: () => {} };

describe('the upload link page', () => {
  it('shows a skeleton while the link is checked', () => {
    state.link = { isLoading: true };
    state.upload = idle;
    expect(render()).toContain('animate-pulse');
  });

  it('says a link that does not work in one message with what to do', () => {
    state.link = { isLoading: false, isError: true, error: new ApiError('This link does not work. Ask the AI app for a new upload link.', 404) };
    const html = render();
    expect(html).toContain('This link does not work');
    expect(html).toContain('Ask the AI app for a new upload link.');
    expect(html).not.toContain('Drop a file');
  });

  it('says the same when the link stopped working while the file was sent', () => {
    state.link = ready;
    state.upload = { ...idle, isError: true, error: new ApiError('x', 404) };
    expect(render()).toContain('This link does not work');
  });

  it('offers a try again for a failure that is not the link', () => {
    state.link = { isLoading: false, isError: true, error: new ApiError('The server is busy.', 503), refetch: () => {} };
    const html = render();
    expect(html).toContain('The server is busy.');
    expect(html).toContain('Try again');
    expect(html).not.toContain('does not work');
  });

  it('shows the index, the limits and the drop zone for a link that works', () => {
    state.link = ready;
    state.upload = idle;
    const html = render();
    expect(html).toContain('Shop');
    expect(html).toContain('Drop a file here, or choose one');
    expect(html).toContain('10 MB');
    expect(html).toContain('10,000 documents');
  });

  it('keeps the link usable and says why when the file was refused (a file that could not be read)', () => {
    state.link = ready;
    state.upload = { ...idle, isError: true, error: new ApiError('The file is not valid JSON.', 400) };
    const html = render();
    expect(html).toContain('The file is not valid JSON.');
    expect(html).toContain('choose the file again');
  });

  it('says what was added, and what was not, when it is done', () => {
    state.link = ready;
    state.upload = { ...idle, isSuccess: true, data: { indexName: 'Shop', total: 3, indexed: 2, failed: 1, outcome: { status: 'partial' }, errors: [{ documentIndex: 2, error: 'bad price' }] } };
    const html = render();
    expect(html).toContain('Added 2 of 3 documents');
    expect(html).toContain('1 could not be added');
    expect(html).toContain('Document 3: bad price');
    expect(html).toContain('This link has been used');
  });

  it('shows a failure card, not a success one, when nothing was added, and says the link is used', () => {
    state.link = ready;
    state.upload = { ...idle, isSuccess: true, data: { indexName: 'Shop', total: 2, indexed: 0, failed: 2, outcome: { status: 'failed' }, errors: [{ documentIndex: -1, error: 'The search service is down' }] } };
    const html = render();
    expect(html).toContain('Nothing was added');
    expect(html).toContain('ask the AI app for a new upload link');
    expect(html).toContain('The search service is down');
    expect(html).toContain('text-destructive');
    expect(html).not.toContain('They are in');
    expect(html).not.toContain('You can close this tab');
  });

  it('says the upload did not finish, with no choose-again and no retry, when the used link failed as a whole', () => {
    state.link = ready;
    state.upload = { ...idle, isError: true, error: new ApiError('The upload did not finish. Ask the AI app for a new upload link.', 500, { code: 'UPLOAD_NOT_FINISHED' }) };
    const html = render();
    expect(html).toContain('The upload did not finish');
    expect(html).toContain('Ask the AI app for a new upload link');
    expect(html).not.toContain('choose the file again');
    expect(html).not.toContain('Drop a file');
    expect(html).not.toContain('Try again');
  });

  it('still offers to choose the file again for a server failure that did not use the link', () => {
    state.link = ready;
    state.upload = { ...idle, isError: true, error: new ApiError('Something went wrong.', 500, { code: 'INTERNAL_ERROR' }) };
    expect(render()).toContain('choose the file again');
  });
});
