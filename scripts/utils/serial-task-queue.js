/** Keep later tasks usable even when an earlier task fails. */
export class SerialTaskQueue {
  #tail = Promise.resolve()

  run(task) {
    const result = this.#tail.then(task)
    this.#tail = result.catch(() => {})
    return result
  }
}
