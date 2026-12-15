/**
 * Backend contract. Mutations must serialize and recheck writer authority after
 * asynchronous work. Raw history is retained until an explicit clear operation.
 * A future ExternalSqliteStorageAdapter can implement the same methods.
 */
export class StorageAdapter {
  async initialize() { throw new Error('StorageAdapter.initialize is not implemented') }
  async appendEvents(_events) { throw new Error('StorageAdapter.appendEvents is not implemented') }
  async listEventChunks() { throw new Error('StorageAdapter.listEventChunks is not implemented') }
  async readEvents(_options) { throw new Error('StorageAdapter.readEvents is not implemented') }
  async clearEvents() { throw new Error('StorageAdapter.clearEvents is not implemented') }
  async getStatus() { throw new Error('StorageAdapter.getStatus is not implemented') }
}
