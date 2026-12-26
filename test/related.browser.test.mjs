import {sheetControls} from './helpers/sheet-controls.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import {withTestDatabase} from './helpers/database.mjs';
import {withBrowser, pageActions, until} from './helpers/browser.mjs';
import {initializeUsers} from '../dist/backend/bootstrap.js';
import {createAuthentication, registerAuthApi} from '../dist/backend/auth.js';
import {registerEntityApi} from '../dist/backend/api.js';
import {registerEntityEvents} from '../dist/backend/entity-events.js';

test('related records page, cache and refresh through the real API', {timeout: 90000}, async t => {
    await withTestDatabase(async ({pool}) => {
        await initializeUsers(pool, {username: 'browser', password: 'browser-test-password'});
        await pool.query("INSERT INTO ssot.estudiantes (legajo, nombre) VALUES ('E001', 'Original')");
        await pool.query("INSERT INTO ssot.departamentos (cod_dep, departamento) VALUES ('DC', 'Computación')");
        await pool.query(`INSERT INTO ssot.materias (cod_mat, cod_dep, materia)
            SELECT 'M' || lpad(n::text, 3, '0'), 'DC', 'Materia ' || n FROM generate_series(1, 202) n`);
        await pool.query(`INSERT INTO ssot.enrolamientos (legajo, cod_mat, cod_dep, año, cuatrimestre)
            SELECT 'E001', cod_mat, cod_dep, 2026, '1C' FROM ssot.materias WHERE cod_mat <> 'M202'`);
        const app = express(), auth = createAuthentication(pool, 'browser-test-secret-with-at-least-32-bytes');
        const publish = registerEntityEvents(app, auth);
        const reads = [];
        let reportRequests = 0;
        let failRelated = false;
        app.use('/api/entities', (req, res, next) => {
            if (req.method === 'POST' && req.path.endsWith('/report')) reportRequests++;
            if (req.method === 'GET') {
                reads.push({entity: req.path.slice(1), query: JSON.parse(req.query.query ?? '{}')});
                if (failRelated && req.path === '/enrolamientos') {
                    failRelated = false;
                    res.status(503).json({error: 'Temporarily unavailable'});
                    return;
                }
            }
            next();
        });
        registerAuthApi(app, pool, auth);
        registerEntityApi(app, pool, auth, publish);
        app.use('/assets', express.static('dist/frontend'));
        app.use(express.static('src/frontend/public'));
        const server = await new Promise(resolve => { const server = app.listen(0, '127.0.0.1', () => resolve(server)); });
        try {
            await withBrowser(async ({send, evaluate, errors}) => {
                const {inPage, waitFor, click, resize, textOf, valueOf} = pageActions({send, evaluate});
                const ready = () => waitFor(() => document.querySelector('.related-rows')?.getAttribute('aria-busy') === 'false');
                const rowCount = () => inPage(() => document.querySelectorAll('.related-rows tbody tr').length);
                await resize(1440, 900);
                await send('Page.navigate', {url: `http://127.0.0.1:${server.address().port}`});
                await waitFor(() => typeof document.querySelector('#login-form')?.onsubmit === 'function');
                await t.test('jump directly, preserve an off-page foreign key and distinguish false from null', async () => {
                    assert.deepEqual(await inPage(sheetControls), {labels: ['1', '19', '20', '21', '200'], jumps: [200, 45],
                        active: false, dirty: true, nullable: null, queries: [1, 80], retained: 42, selected: 'current'});
                });
                await inPage(() => {
                    document.querySelector('#login-user').value = 'browser';
                    document.querySelector('#identity-form').requestSubmit();
                    document.querySelector('#login-password').value = 'browser-test-password';
                    document.querySelector('#login-form').requestSubmit();
                });
                await waitFor(() => !document.querySelector('#workspace').disabled && document.querySelector('[data-entity=estudiantes]'));
                await waitFor(() => {
                    if (document.querySelector('#workspace').disabled) return false;
                    document.querySelector('[data-entity=estudiantes]').click();
                    return true;
                });
                await waitFor(() => !document.querySelector('#workspace').disabled && document.querySelector('tbody [name=nombre]'));
                await inPage(() => {
                    const input = document.querySelector('tbody [name=nombre]');
                    input.value = 'Unsaved draft';
                    input.dispatchEvent(new Event('input', {bubbles: true}));
                });
                reads.length = 0;
                await click('tbody [aria-label="Ver datos actuales"]');
                await ready();

                await t.test('only the current association page and exact visible target keys are fetched', async () => {
                    assert.equal(await rowCount(), 10);
                    assert.match(await textOf('.related-controls [role=status]'), /201 registros, página 1 \/ 21/);
                    assert.match(await textOf('.related-scroll'), /M001 — DC — Materia 1/);
                    assert.match(await textOf('.related-scroll'), /2026/);
                    assert.match(await textOf('.related-scroll'), /1C/);
                    assert.deepEqual(reads.filter(read => read.entity === 'enrolamientos'), [
                        {entity: 'enrolamientos', query: {where: {legajo: 'E001'}, page: 1}},
                    ]);
                    const targets = reads.filter(read => read.entity === 'materias');
                    assert.equal(targets.length, 10);
                    assert.ok(targets.every(({query}) => query.where.cod_dep === 'DC' && /^M0[01]\d$/.test(query.where.cod_mat)));
                });
                await t.test('returning to a visited page uses the dialog cache', async () => {
                    await click('.related-controls [aria-label="Ir a página 2"]');
                    await ready();
                    assert.match(await textOf('.related-controls [role=status]'), /2 \/ 21/);
                    assert.match(await textOf('.related-scroll'), /M011 — DC — Materia 11/);
                    const count = reads.length;
                    await click('.related-controls [aria-label=Anterior]');
                    await ready();
                    assert.match(await textOf('.related-controls [role=status]'), /1 \/ 21/);
                    assert.equal(reads.length, count);
                });
                await t.test('live changes refresh target labels and association membership while preserving drafts', async () => {
                    await pool.query("UPDATE ssot.materias SET materia = 'Updated elsewhere' WHERE cod_mat = 'M001'");
                    publish('materias');
                    await waitFor(() => document.querySelector('.related-scroll').textContent.includes('Updated elsewhere'));
                    await pool.query("INSERT INTO ssot.enrolamientos (legajo, cod_mat, cod_dep, año, cuatrimestre) VALUES ('E001', 'M202', 'DC', 2026, '1C')");
                    publish('enrolamientos');
                    await waitFor(() => document.querySelector('.related-controls [role=status]').textContent.includes('202 registros'));
                    assert.equal(await valueOf('.table-scroll tbody [name=nombre]'), 'Unsaved draft');
                });
                await t.test('a failed related load can retry without closing the review', async () => {
                    failRelated = true;
                    await click('.related-controls [aria-label="Actualizar registros relacionados"]');
                    await ready();
                    assert.match(await textOf('.related-controls [role=status]'), /Temporarily unavailable/);
                    assert.equal(await valueOf('.table-scroll tbody [name=nombre]'), 'Unsaved draft');
                    await click('.related-controls [aria-label="Actualizar registros relacionados"]');
                    await ready();
                    assert.equal(await rowCount(), 10);
                    assert.match(await textOf('.related-controls [role=status]'), /202 registros/);
                });
                await t.test('mobile overflow stays inside the dialog and closing releases subscriptions', async () => {
                    await resize(320, 700);
                    assert.equal(await inPage(() => {
                        const dialog = document.querySelector('.review-dialog');
                        return dialog.scrollWidth <= dialog.clientWidth && document.documentElement.scrollWidth <= innerWidth;
                    }), true);
                    await click('.review-dialog > button');
                    await waitFor(() => !document.querySelector('.review-dialog'));
                    const count = reads.length;
                    publish('materias');
                    // Await an SSE event after the change, instead of assuming delivery timing.
                    publish('estudiantes');
                    await waitFor(() => document.querySelector('#status').textContent.includes('Hay datos nuevos'));
                    assert.equal(reads.length, count);
                    assert.equal(await valueOf('.table-scroll tbody [name=nombre]'), 'Unsaved draft');
                });
                await t.test('inline relationships load on expansion and offer search, sorting and typed filters', async () => {
                    const before = reads.length;
                    await click('.table-scroll [aria-label="Registros relacionados"]');
                    assert.equal(await inPage(() => document.querySelector('.inline-related details').open), false);
                    assert.equal(reads.length, before);
                    await click('.inline-related summary');
                    await ready();
                    assert.equal(await rowCount(), 10);
                    await inPage(() => {
                        const input = document.querySelector('.inline-related input[type=search]');
                        input.value = 'M200';
                        input.dispatchEvent(new Event('input', {bubbles: true}));
                    });
                    await ready();
                    assert.equal(await rowCount(), 1);
                    assert.match(await textOf('.related-scroll'), /M200/);
                    await inPage(() => {
                        const input = document.querySelector('.inline-related input[type=search]');
                        input.value = '';
                        input.dispatchEvent(new Event('input', {bubbles: true}));
                    });
                    await ready();
                    await inPage(() => {
                        const sort = document.querySelector('.inline-related [aria-label="Ordenar por"]');
                        sort.value = 'cod_mat';
                        sort.dispatchEvent(new Event('change', {bubbles: true}));
                    });
                    await ready();
                    await click('.inline-related [aria-label="Orden ascendente"]');
                    await ready();
                    assert.match(await textOf('.related-scroll tbody tr:first-child'), /M202/);
                    await click('.inline-related [aria-label^="Filtrar por columnas"]');
                    await inPage(() => {
                        const dialog = document.querySelector('.column-filters');
                        const label = [...dialog.querySelectorAll('form > label')].find(label => label.textContent.includes('Año'));
                        label.querySelector('input').click();
                        const field = label.nextElementSibling;
                        const none = field.querySelector('input[type=checkbox]');
                        if (none?.checked) none.click();
                        field.querySelector('input[type=number]').value = '2025';
                        dialog.querySelector('form').requestSubmit();
                    });
                    await waitFor(() => !document.querySelector('.column-filters'));
                    await ready();
                    assert.match(await textOf('.related-scroll'), /Sin registros/);
                    assert.equal(await valueOf('.table-scroll tbody [name=nombre]'), 'Unsaved draft');
                    assert.equal(await inPage(() => document.documentElement.scrollWidth <= innerWidth), true);
                    await click('.table-scroll [aria-label="Registros relacionados"]');
                    assert.equal(await inPage(() => !!document.querySelector('.inline-related')), false);
                });
                await t.test('ending the session closes the review before clearing cached data', async () => {
                    await click('.table-scroll tbody [aria-label="Ver datos actuales"]');
                    await ready();
                    const count = reads.length;
                    await inPage(() => window.dispatchEvent(new Event('sessionexpired')));
                    await waitFor(() => !document.querySelector('.review-dialog') && document.querySelector('#workspace').hidden);
                    assert.equal(reads.length, count, 'Clearing the session must not start new related-record requests');
                });
                await t.test('reports discover fields, paginate, filter and refresh without domain imports', async () => {
                    await inPage(() => {
                        document.querySelector('#login-user').value = 'browser';
                        document.querySelector('#identity-form').requestSubmit();
                        document.querySelector('#login-password').value = 'browser-test-password';
                        document.querySelector('#login-form').requestSubmit();
                    });
                    await waitFor(() => !document.querySelector('#workspace').disabled && !document.querySelector('#session').hidden);
                    await click('#open-reports');
                    await waitFor(() => document.querySelector('.reports-page')?.getAttribute('aria-busy') === 'false');
                    await inPage(() => {
                        const select = document.querySelector('[aria-label="Tabla del reporte"]');
                        select.value = 'materias';
                        select.dispatchEvent(new Event('change', {bubbles: true}));
                    });
                    await waitFor(() => document.querySelector('.report-results td')?.textContent === '202');
                    await inPage(() => {
                        const group = document.querySelector('.reports-page details > fieldset');
                        [...group.querySelectorAll('label')].find(label => label.textContent === 'Código').querySelector('input').click();
                        document.querySelector('.reports-page form').requestSubmit();
                    });
                    await waitFor(() => document.querySelector('.reports-page [role=status]').textContent.includes('202 resultados'));
                    assert.equal(await inPage(() => document.querySelectorAll('.report-results tbody tr').length), 10);
                    await click('[aria-label="Página siguiente del reporte"]');
                    await waitFor(() => document.querySelector('.report-results tbody tr:first-child td')?.textContent === 'M011');
                    await inPage(() => {
                        const input = document.querySelector('.reports-page input[type=search]');
                        input.value = 'Updated elsewhere';
                        input.dispatchEvent(new Event('input', {bubbles: true}));
                    });
                    await waitFor(() => document.querySelector('.reports-page [role=status]').textContent.includes('1 resultados'));
                    assert.equal(await inPage(() => document.querySelectorAll('.report-results tbody tr').length), 1);
                    await pool.query("UPDATE ssot.materias SET materia = 'Updated elsewhere' WHERE cod_mat = 'M002'");
                    publish('materias');
                    await waitFor(() => document.querySelector('.reports-page [role=status]').textContent.includes('2 resultados'));
                    assert.equal(await inPage(() => document.documentElement.scrollWidth <= innerWidth), true);
                    await inPage(() => {
                        const select = document.querySelector('[aria-label="Tabla del reporte"]');
                        select.value = 'usuarios';
                        select.dispatchEvent(new Event('change', {bubbles: true}));
                    });
                    await waitFor(() => document.querySelector('.reports-page [role=status]').textContent.includes('1 resultados'));
                    assert.doesNotMatch(await textOf('.reports-page details'), /Contraseña|Sesión|recuperacion|contrasena_hash/);
                    await click('[data-entity=estudiantes]');
                    await waitFor(() => !document.querySelector('.reports-page') && !document.querySelector('#workspace').disabled);
                    const before = reportRequests;
                    const studentReads = reads.filter(read => read.entity === 'estudiantes').length;
                    publish('materias');
                    publish('estudiantes');
                    await until(() => reads.filter(read => read.entity === 'estudiantes').length > studentReads);
                    assert.equal(reportRequests, before, 'Leaving the report releases its live subscription');
                });
                await t.test('joined reports choose paths and join types, count distinct records and refresh joined dependencies', async () => {
                    await pool.query("INSERT INTO ssot.estudiantes (legajo, nombre) VALUES ('E002', 'Unmatched')");
                    await waitFor(() => !document.querySelector('#workspace').disabled);
                    await click('#open-reports');
                    await waitFor(() => document.querySelector('.reports-page')?.getAttribute('aria-busy') === 'false');
                    await inPage(() => {
                        const select = document.querySelector('[aria-label="Tabla del reporte"]');
                        select.value = 'estudiantes';
                        select.dispatchEvent(new Event('change', {bubbles: true}));
                    });
                    await waitFor(() => document.querySelector('.report-results td')?.textContent === '2');
                    const add = async (source, label) => {
                        await inPage((source, label) => {
                            const origin = document.querySelector('[aria-label="Origen de la relación"]');
                            origin.value = String(source);
                            origin.dispatchEvent(new Event('change', {bubbles: true}));
                            const relation = document.querySelector('[aria-label="Relación"]');
                            relation.value = [...relation.options].find(option => option.textContent.startsWith(label)).value;
                            document.querySelector('[aria-label="Tipo de nueva unión"]').value = 'left';
                            [...document.querySelectorAll('.report-joins button')].find(button => button.textContent === 'Agregar relación').click();
                        }, source, label);
                        await waitFor(() => !document.querySelector('.report-joins').disabled && document.querySelector('.reports-page').getAttribute('aria-busy') === 'false');
                    };
                    await add(0, 'Inscripciones');
                    await add(1, 'Materias');
                    assert.equal(await inPage(() => document.querySelectorAll('.report-join-step').length), 2);
                    await inPage(() => {
                        [...document.querySelectorAll('.report-groups > label')].find(label => label.textContent === 'Estudiantes · Nombre').querySelector('input').click();
                        for (const label of document.querySelectorAll('.report-measures > label')) {
                            if (label.textContent.startsWith('Registros distintos')) label.querySelector('input').click();
                        }
                        document.querySelector('.reports-page form').requestSubmit();
                    });
                    await waitFor(() => document.querySelector('.report-results th')?.textContent === 'Estudiantes · Nombre');
                    assert.deepEqual(await inPage(() => [...document.querySelectorAll('.report-results tbody tr')].map(tr => [...tr.cells].map(cell => cell.textContent))), [
                        ['Original', '202', '1', '202', '202'], ['Unmatched', '1', '1', '0', '0'],
                    ]);
                    assert.equal(await inPage(() => {
                        const results = document.querySelector('.report-results').getBoundingClientRect();
                        const header = document.querySelector('.report-results thead').getBoundingClientRect();
                        const row = document.querySelector('.report-results tbody tr').getBoundingClientRect();
                        return results.height >= header.height + row.height && results.bottom <= innerHeight;
                    }), true, 'Report results remain visible below the controls on a phone');
                    const before = reportRequests;
                    await pool.query("DELETE FROM ssot.enrolamientos WHERE cod_mat = 'M202'");
                    publish('enrolamientos');
                    await waitFor(() => document.querySelector('.report-results tbody tr td:nth-child(2)')?.textContent === '201');
                    assert.equal(reportRequests, before + 1);
                    publish('materias');
                    await until(() => reportRequests === before + 2);
                    await waitFor(() => document.querySelector('.reports-page').getAttribute('aria-busy') === 'false');
                    assert.equal(await inPage(() => document.documentElement.scrollWidth <= innerWidth), true);
                    await inPage(() => {
                        const select = document.querySelector('[aria-label="Tipo de unión 1"]');
                        select.value = 'inner';
                        select.dispatchEvent(new Event('change', {bubbles: true}));
                    });
                    await waitFor(() => document.querySelector('.report-results td')?.textContent === '201');
                    await add(1, 'Estudiantes');
                    assert.equal(await inPage(() => document.querySelector('[aria-label="Origen de la relación"]').options.length), 4);
                    assert.equal(await inPage(() => {
                        const labels = [...document.querySelectorAll('.report-groups label')].map(label => label.textContent);
                        return labels.includes('Estudiantes · Nombre') && labels.some(label => label.includes('(4) · Nombre'));
                    }), true);
                    await click('[aria-label="Quitar unión 1 y sus dependientes"]');
                    await waitFor(() => document.querySelector('.report-results td')?.textContent === '2');
                    assert.equal(await inPage(() => document.querySelectorAll('.report-join-step').length), 0);
                    await inPage(() => window.dispatchEvent(new Event('sessionexpired')));
                    await waitFor(() => document.querySelector('#workspace').hidden);
                    assert.equal(await inPage(() => !!document.querySelector('.reports-page')), false);
                });
                assert.deepEqual(errors, []);
            });
        } finally {
            server.closeAllConnections();
            await new Promise(resolve => server.close(resolve));
        }
    });
});
