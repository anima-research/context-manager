import { JsStore } from '@animalabs/chronicle';

/**
 * Gives every store of the process the calls of a chronicle that says where a list's items are kept,
 * worked out from the published one: an item's place is a number its text got when it was first seen,
 * and its text gives what `getStateJson` does.
 * What is derived outlives a reopen, until `forget`.
 */
export function placeItems(): { read: number[]; derived: Map<string, Buffer[]>; forget(): void } {
  const places = new Map<string, number>();
  const texts: string[] = [];
  const seen = { read: [] as number[], derived: new Map<string, Buffer[]>(), forget(): void { seen.read.length = 0; seen.derived.clear(); } };
  Object.assign(JsStore.prototype, {
    getStateItemPlaces(this: JsStore, id: string): Buffer | null {
      const items = this.getStateJson(id) as unknown;
      if (!Array.isArray(items)) return null;
      return Buffer.from(BigUint64Array.from(items, (item) => {
        const text = JSON.stringify(item, (_, value) => (typeof value === 'bigint' ? (JSON as unknown as { rawJSON(text: string): unknown }).rawJSON(String(value)) : value));
        let place = places.get(text);
        if (place === undefined) { places.set(text, place = texts.length); texts.push(text); }
        return BigInt(place);
      }).buffer);
    },
    getItemsAtPlaces(this: JsStore, wanted: number[]): Buffer {
      if (this.isClosed()) throw Object.assign(new Error('View has been closed'), { code: 'StoreClosed' });
      this.currentBranch(); // throws where the handle's branch was deleted
      seen.read.push(...wanted);
      return Buffer.from(`[${wanted.map((place) => texts[place]).join(',')}]`);
    },
    putDerived(name: string, data: Buffer, replace: boolean): void {
      seen.derived.set(name, [...(replace ? [] : seen.derived.get(name) ?? []), data]);
    },
    getDerived: (name: string): Buffer[] => seen.derived.get(name) ?? [],
  });
  return seen;
}

export function unplaceItems(): void {
  for (const call of ['getStateItemPlaces', 'getItemsAtPlaces', 'putDerived', 'getDerived']) delete (JsStore.prototype as unknown as Record<string, unknown>)[call];
}
