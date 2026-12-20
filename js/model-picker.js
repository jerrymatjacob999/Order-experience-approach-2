// A model dropdown in front of the free-text model box. The text box stays the value that the
// rest of the page reads; the dropdown fills it. "Other model id…" reveals the box for any id
// that is not in the list. A list-only <datalist> hid every model but the one already typed.
import { modelLabel } from './llm.js';

const OTHER = '__other';
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

export function modelPicker(select, input, onChange = () => {}) {
  let ids = [];
  let blank = ''; // label of an optional first choice that leaves the id empty ("Same as the scoring model")
  const sync = () => {
    input.hidden = (ids.length > 0 || blank) && select.value !== OTHER;
    select.title = select.value === OTHER ? 'Type any model id' : select.value ? modelLabel(select.value) : blank;
  };
  select.addEventListener('change', () => {
    input.value = select.value === OTHER ? '' : select.value;
    sync();
    if (select.value === OTHER) input.focus();
    onChange();
  });
  const api = {
    /** Offer these ids (preset or loaded from the provider); keeps the current choice. */
    setOptions(list, { blankLabel = '' } = {}) {
      ids = [...new Set((list || []).filter(Boolean))];
      blank = blankLabel;
      select.innerHTML = (blank ? `<option value="">${esc(blank)}</option>` : '') + ids.map((id) => `<option value="${esc(id)}">${esc(modelLabel(id))}</option>`).join('') + `<option value="${OTHER}">Other model id…</option>`;
      select.hidden = !ids.length && !blank;
      api.set(input.value.trim());
    },
    /** Choose a model id ('' leaves the box empty for the user to type). */
    set(id) {
      input.value = id || '';
      if (ids.length || blank) select.value = !id && blank ? '' : id && ids.includes(id) ? id : OTHER;
      sync();
    },
    get: () => input.value.trim(),
    set disabled(off) { select.disabled = off; input.disabled = off; },
  };
  return api;
}
