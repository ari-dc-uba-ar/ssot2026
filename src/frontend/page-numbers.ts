import {element} from './dom.js';

// Use the same query path as previous/next so drafts and active filters survive.
export function pageNumbers(holder: HTMLElement, current: number, total: number, go: (page: number) => void) {
    holder.replaceChildren();
    if (total <= 1) return;
    const pages = new Set([1, current - 1, current, current + 1, total]);
    let last = 0;
    for (const n of pages) {
        if (n < 1 || n > total) continue;
        if (n - last > 1) holder.append(element('span', '…'));
        const button = element('button', String(n));
        button.type = 'button';
        button.setAttribute('aria-label', 'Ir a página ' + n);
        if (n === current) button.setAttribute('aria-current', 'page');
        else button.onclick = () => go(n);
        holder.append(button);
        last = n;
    }
    if (total <= 5) return;
    const jump = element('input');
    jump.type = 'number';
    jump.min = '1';
    jump.max = String(total);
    jump.placeholder = 'Ir a…';
    jump.setAttribute('aria-label', 'Ir a página');
    // Navigation inside a reference editor must never mark the row as edited.
    jump.oninput = jump.onchange = event => event.stopPropagation();
    jump.onkeydown = event => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        event.stopPropagation();
        if (jump.checkValidity() && Number.isInteger(jump.valueAsNumber) && jump.valueAsNumber !== current)
            go(jump.valueAsNumber);
    };
    holder.append(jump);
}

export function pageStrip() {
    const holder = element('span');
    holder.className = 'page-numbers';
    return holder;
}
