export class RemoteBrowserError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = "RemoteBrowserError"
    this.code = code
  }
}
