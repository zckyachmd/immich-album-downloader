import { strict as assert } from "node:assert";
import { test } from "node:test";
import { AlbumSelection } from "../../src/tui/albumSelection";

test("album selection survives filtering and removes inaccessible albums", () => {
  const albums = [
    { id: "one", albumName: "Bali", assetCount: 3 },
    { id: "two", albumName: "Bandung", assetCount: 5 },
    { id: "three", albumName: "Bali", assetCount: 2 },
  ];
  const selection = new AlbumSelection(albums);
  selection.toggleFocused();
  selection.search("bandung");
  selection.selectVisible();
  assert.deepEqual(selection.selectedIds, ["one", "two"]);
  assert.equal(selection.hiddenCount, 1);
  selection.search("bali");
  selection.move(1);
  selection.toggleFocused();
  assert.deepEqual(selection.selectedIds, ["one", "two", "three"]);
  assert.deepEqual(selection.replace([albums[0], albums[2]]), ["two"]);
  assert.deepEqual(selection.selectedIds, ["one", "three"]);
});

test("large collections retain selection outside a filter", () => {
  const albums = Array.from({ length: 10000 }, (_, index) => ({
    id: String(index), albumName: `Album ${index}`, assetCount: index,
  }));
  const selection = new AlbumSelection(albums);
  selection.selectAll();
  selection.search("Album 9999");
  assert.equal(selection.visible.length, 1);
  assert.equal(selection.hiddenCount, 9999);
  assert.equal(selection.selectedIds.length, 10000);
});
