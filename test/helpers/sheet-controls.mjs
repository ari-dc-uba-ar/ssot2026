// Self-contained browser checks, also usable without a database connection.
export async function sheetControls() {
    const {createRowEditor} = await import('/assets/row-editor.js');
    const {createReferenceEditors} = await import('/assets/reference-editor.js');
    const {pageStrip, pageNumbers} = await import('/assets/page-numbers.js');
    const strip = pageStrip();
    const jumps = [];
    pageNumbers(strip, 20, 200, number => jumps.push(number));
    const labels = [...strip.querySelectorAll('button')].map(b => b.textContent);
    strip.querySelector('[aria-current="page"]').click();
    strip.querySelector('button:last-of-type').click();
    const jump = strip.querySelector('input');
    for (const value of ['0', '3.5', '201', '45']) {
        jump.value = value;
        jump.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter'}));
    }
    const column = {name: 'flag', label: 'Activo', type: 'boolean', nullable: false, optionalOnUpdate: false,
        constraints: {options: null, minLength: null, maxLength: null}};
    const editor = createRowEditor({inputs: [column], columns: [column]}, [], {flag: true});
    const field = editor.cells[0].field;
    document.body.append(field);
    try { field.querySelector('input[type=checkbox]').click(); }
    finally { field.remove(); }
    const nullable = {...column, nullable: true};
    const empty = createRowEditor({inputs: [nullable], columns: [nullable]}, [], {flag: null});
    const queries = [];
    const [picker] = createReferenceEditors({inputs: [{name: 'fk', label: 'Referencia', nullable: false}]}, [{
        reference: {entity: 'target', fields: {fk: 'id'}, displayFields: ['id']}, rows: [],
        target: {browsing: {pageSize: 1}, columns: [{name: 'id', type: 'integer'}]},
        load: async ({page}) => {
            queries.push(page);
            return {rows: [{id: page}], versions: [], window: {kind: 'page', page, matched: 80, total: 80}};
        }
    }], {fk: 42}, false);
    await picker.refresh();
    picker.field.querySelector('.page-numbers button:last-of-type').click();
    await new Promise(resolve => setTimeout(resolve, 0));
    return {labels, jumps, active: editor.read().flag, dirty: editor.dirty(), nullable: empty.read().flag,
        queries, retained: picker.read()[0][1], selected: picker.field.querySelector('select').value};
}
