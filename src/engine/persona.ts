import type { Persona } from '../types/avalon';

/**
 * Public table personas. They change voice, risk appetite and target
 * preference only; they never reveal or grant role knowledge.
 */
export const PERSONAS: readonly Persona[] = Object.freeze([
  Object.freeze({ id: 'bulwark', name: '鐵壁', speech: '短句、務實、先問證據', boldness: 0.2, caution: 0.9 }),
  Object.freeze({ id: 'ember', name: '餘燼', speech: '熱切、煽動、主動帶風向', boldness: 0.9, caution: 0.2 }),
  Object.freeze({ id: 'veil', name: '帷幕', speech: '委婉、試探、少下結論', boldness: 0.5, caution: 0.6 }),
  Object.freeze({ id: 'lynx', name: '山貓', speech: '尖銳、質問、逼人表態', boldness: 0.7, caution: 0.5 }),
  Object.freeze({ id: 'abbot', name: '院長', speech: '沉穩、引導、重視秩序', boldness: 0.4, caution: 0.7 }),
  Object.freeze({ id: 'jester', name: '弄臣', speech: '戲謔、反諷、用玩笑施壓', boldness: 0.8, caution: 0.3 }),
  Object.freeze({ id: 'gale', name: '疾風', speech: '急促、直接、催促決斷', boldness: 0.85, caution: 0.25 }),
  Object.freeze({ id: 'oath', name: '守誓', speech: '莊重、重承諾、強調一致性', boldness: 0.3, caution: 0.85 }),
  Object.freeze({ id: 'mask', name: '假面', speech: '含糊、反問、善於誤導', boldness: 0.6, caution: 0.55 }),
  Object.freeze({ id: 'lantern', name: '燈籠', speech: '溫和、觀察、整理線索', boldness: 0.35, caution: 0.75 }),
]);

export function personaForSeat(seatId: number): Persona {
  const index = ((seatId % PERSONAS.length) + PERSONAS.length) % PERSONAS.length;
  return PERSONAS[index];
}
