/**
 * Cache LRU nhỏ có giới hạn (v0.3.25): cache chương EPUB ở App trước đây
 * là Map không giới hạn — tìm trong sách 740 chương là nạp cả 740 chương
 * vào RAM giữ suốt phiên, càng đọc về cuối càng nặng. LRU giữ tối đa
 * `capacity` mục gần nhất.
 */
export class LruCache<K, V> {
  private map = new Map<K, V>();

  constructor(private capacity: number) {}

  get(key: K): V | undefined {
    const v = this.map.get(key);
    if (v !== undefined) {
      // Chạm vào thì thành mới nhất.
      this.map.delete(key);
      this.map.set(key, v);
    }
    return v;
  }

  set(key: K, value: V): void {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.capacity) {
      const oldest = this.map.keys().next().value as K;
      this.map.delete(oldest);
    }
  }

  get size(): number {
    return this.map.size;
  }
}
