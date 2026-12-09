export class ApiError extends Error {
  statusCode: number
  isOperational: boolean
  extra?: Record<string, unknown>

  constructor(
    statusCode: number,
    message: string,
    extra?: Record<string, unknown>,
    isOperational = true
  ) {
    super(message)
    this.statusCode = statusCode
    this.isOperational = isOperational
    this.extra = extra
    Object.setPrototypeOf(this, ApiError.prototype)
  }
}
