import test from 'node:test';
import assert from 'node:assert/strict';
import { keepTogetherParts } from '../frontend/keep-together.js';

const kept = text => keepTogetherParts(text).filter(part => part.keep).map(part => part.text);

test('strekninger og tidsrom deles ikke ved tankestreken', () => {
  assert.deepEqual(kept('Bane NOR registrerer bare unntaksvis tog på strekningen Røros–Støren, så vi kan som regel ikke vise eksakte tidspunkt her.'), ['Røros–Støren']);
  assert.deepEqual(kept('Arbeidstog 54907 Borgestad–Skien kl. 07:55–13:55.'), ['Borgestad–Skien', 'kl. 07:55–13:55']);
  assert.deepEqual(kept('Står 11 min 08:56–09:07'), ['11 min', '08:56–09:07']);
  assert.deepEqual(kept('Voss–Myrdal–Finse'), ['Voss–Myrdal–Finse']);
  // En tankestrek med mellomrom står sammen med ordet foran, så ingen linje begynner med den.
  assert.deepEqual(kept('Støren – Tynset – Hamar'), ['Støren –', 'Tynset –']);
  // Heller ikke etter et klokkeslett eller et tognummer, eller med «·».
  assert.deepEqual(kept('tir. 22. des. kl. 07:00 – tir. 22. des. kl. 15:13'), ['tir. 22. des. kl. 07:00 –', 'tir. 22. des. kl. 15:13']);
  assert.deepEqual(kept('Tog 53344 · Hallingskeid–Myrdal'), ['Tog 53344 ·', 'Hallingskeid–Myrdal']);
  assert.deepEqual(kept('2385 · SJ Norge · R60'), ['2385 ·', 'Norge ·']);
});

test('tall og enhet, klokkeslett, ord med nummer og datoer deles ikke', () => {
  assert.deepEqual(kept('Forsinket +4 min'), ['+4 min']);
  assert.deepEqual(kept('Kjøretid 1 t 1 min'), ['1 t 1 min']);
  assert.deepEqual(kept('Kjøretid 2 t'), ['2 t']);
  assert.deepEqual(kept('Rutegraf-tog er hentet kl. 14:00'), ['kl. 14:00']);
  assert.deepEqual(kept('Tog 55219 på Spor 1, Rutegraf 11'), ['Tog 55219', 'Spor 1', 'Rutegraf 11']);
  assert.deepEqual(kept('Tirsdag 22. des. 2026'), ['22. des.']);
});

test('vanlig tekst og ord som bare ligner, holdes ikke sammen', () => {
  assert.deepEqual(kept('Toget står bare i rutegrafen hos Bane NOR'), []);
  assert.deepEqual(kept('5 minutter'), []);
  assert.deepEqual(kept('Sist oppdatert –'), []);
  assert.deepEqual(keepTogetherParts('Røros–Støren, så').map(part => part.text).join(''), 'Røros–Støren, så');
});
