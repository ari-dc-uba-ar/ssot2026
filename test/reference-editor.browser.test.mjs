import assert from 'node:assert/strict';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import test from 'node:test';
import {withBrowser, pageActions} from './helpers/browser.mjs';

test('reference searches preserve the selection and never offer stale options', async () => {
    const server = createServer(async ({url}, res) => {
        if (url === '/') return res.writeHead(200, {'Content-Type': 'text/html'}).end('<!doctype html><main></main>');
        if (!/^\/(?:[\w-]+\/)*[\w-]+\.js$/.test(url)) return res.writeHead(404).end();
        try {
            const code = await readFile(new URL('../dist/frontend' + url, import.meta.url));
            res.writeHead(200, {'Content-Type': 'text/javascript'}).end(code);
        } catch { res.writeHead(404).end(); }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
        await withBrowser(async browser => {
            const {inPage, waitFor} = pageActions(browser);
            await browser.send('Page.navigate', {url: 'http://127.0.0.1:' + server.address().port});
            await waitFor(() => !!document.querySelector('main'));
            const observed = await inPage(async () => {
                const {createReferenceEditors} = await import('/reference-editor.js');
                const reference = {entity: 'items', fields: {item_id: 'id'}, displayFields: ['name']};
                const rows = [{id: '1', name: 'Uno'}, {id: '2', name: 'Dos'}];
                const target = {columns: [], browsing: {pageSize: 10}};
                const response = rows => ({rows, versions: [], window: {kind: 'page', page: 1, matched: rows.length}});
                let load = async () => response(rows);
                const [control] = createReferenceEditors({inputs: [{name: 'item_id', label: 'Item'}]},
                    [{reference, target, rows, load: () => load()}], {item_id: '1'}, false);
                const select = control.field.querySelector('select');
                await control.refresh();
                let finish;
                load = () => new Promise(resolve => { finish = resolve; });
                const pending = control.refresh();
                const blocked = select.disabled;
                load = async () => { throw Error('offline'); };
                await control.refresh();
                finish(response(rows));
                await pending;
                const failed = select.disabled && control.error.textContent === 'offline';
                load = async () => response([]);
                await control.refresh();
                return [blocked, failed, select.disabled, select.selectedOptions[0].text, control.read()];
            });
            assert.deepEqual(observed, [true, true, false, '1 — Uno', [['item_id', '1']]]);
        });
    } finally { server.close(); }
});
