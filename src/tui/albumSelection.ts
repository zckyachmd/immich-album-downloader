import type { ImmichAlbum } from "../lib/types";

/** Selection is keyed by album ID so filtering never changes its meaning. */
export class AlbumSelection {
  private albums: ImmichAlbum[] = [];
  private selected = new Set<string>();
  private focusedId: string | undefined;
  private query = "";

  constructor(albums: readonly ImmichAlbum[]) {
    this.replace(albums);
  }

  replace(albums: readonly ImmichAlbum[]): string[] {
    const available = new Set(albums.map(album => album.id));
    const removed = [...this.selected].filter(id => !available.has(id));
    for (const id of removed) this.selected.delete(id);
    this.albums = [...albums];
    if (!this.focusedId || !available.has(this.focusedId)) {
      this.focusedId = this.visible[0]?.id;
    }
    this.ensureVisibleFocus();
    return removed;
  }

  get visible(): ImmichAlbum[] {
    const query = this.query.toLowerCase();
    return this.albums.filter(album => album.albumName.toLowerCase().includes(query));
  }

  get focused(): ImmichAlbum | undefined {
    return this.visible.find(album => album.id === this.focusedId);
  }

  get selectedAlbums(): ImmichAlbum[] {
    return this.albums.filter(album => this.selected.has(album.id));
  }

  get selectedIds(): string[] {
    return this.selectedAlbums.map(album => album.id);
  }

  get hiddenCount(): number {
    return this.selected.size - this.visible.filter(album => this.selected.has(album.id)).length;
  }

  isSelected(id: string): boolean {
    return this.selected.has(id);
  }

  search(query: string): void {
    this.query = query;
    this.ensureVisibleFocus();
  }

  move(delta: number): void {
    const visible = this.visible;
    if (!visible.length) return;
    const index = Math.max(0, visible.findIndex(album => album.id === this.focusedId));
    this.focusedId = visible[Math.max(0, Math.min(visible.length - 1, index + delta))].id;
  }

  toggleFocused(): void {
    const id = this.focused?.id;
    if (!id) return;
    if (this.selected.has(id)) this.selected.delete(id);
    else this.selected.add(id);
  }

  selectVisible(): void {
    for (const album of this.visible) this.selected.add(album.id);
  }

  selectAll(): void {
    for (const album of this.albums) this.selected.add(album.id);
  }

  private ensureVisibleFocus(): void {
    const visible = this.visible;
    if (!visible.some(album => album.id === this.focusedId)) this.focusedId = visible[0]?.id;
  }
}
