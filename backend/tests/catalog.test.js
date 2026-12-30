import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCatalogIndex, catalogMatches } from '../services/catalogMatch.js';

const rows = [
  ['Paracetamol 500mg', 'Acetaminophen', 'tablets'],
  ['Pacimol 650', 'Paracetamol 650mg', 'tablet'],
  ['Sample Aller 10mg', 'Cetirizine', 'tablets'],
  ['Sample Allergy Drops', 'Cetirizine 10mg/ml', 'ml'],
  ['Omeprazole 20mg', 'Omeprazole', 'capsules'],
  ['Nurofen 200mg', 'Ibuprofen 200mg', 'tablets'],
].map(([medicine_name, generic_name, unit_type], i) => ({ id: i + 1, medicine_name, generic_name, unit_type }));
const index = buildCatalogIndex(rows);

test('inventory ranking handles missing letters, transpositions, brand and generic names', () => {
  for (const [term, ids] of [
    ['paratomol', [1, 2]], ['paracetmol 500 mg tablets', [1]], ['omperazole', [5]], ['ibuporfen', [6]],
  ]) {
    const result = catalogMatches(term, index);
    assert.deepEqual(result.matches, []);
    assert.deepEqual(result.suggestions.map(row => row.id), ids, term);
  }
  assert.deepEqual(catalogMatches('cetirizine tablets', index).matches.map(row => row.id), [3]);
  for (const term of ['Ibuprofen 800 mg', 'Omperazole tablets', 'Cetacin', '500mg', '']) {
    assert.deepEqual(catalogMatches(term, index), { matches: [], suggestions: [] }, term);
  }
});

test('all products remain searchable beyond the fiftieth row', () => {
  const catalog = Array.from({ length: 120 }, (_, i) => ({ id: i, medicine_name: 'Product ' + i }));
  catalog.push({ id: 120, medicine_name: 'Wysolone', pzn: '0012345' });
  const full = buildCatalogIndex(catalog);
  for (const product of catalog) assert.deepEqual(catalogMatches(product.medicine_name, full).matches, [product]);
  assert.deepEqual(catalogMatches('wysolne', full).suggestions, [catalog.at(-1)]);
  assert.deepEqual(catalogMatches('0012345', full).matches, [catalog.at(-1)]);
});
