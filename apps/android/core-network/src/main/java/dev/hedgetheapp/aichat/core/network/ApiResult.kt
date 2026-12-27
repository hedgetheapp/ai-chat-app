package dev.hedgetheapp.aichat.core.network

enum class HttpKind {
    OK, AUTH_REQUIRED, FORBIDDEN, NOT_FOUND, CONFLICT, RATE_LIMITED, CLIENT_ERROR, SERVER_ERROR, UNKNOWN
}

sealed interface ApiResult<out T> {
    data class Ok<T>(val value: T, val status: Int) : ApiResult<T>
    data class Err(
        val kind: HttpKind,
        val status: Int,
        val rawBody: String?,
        // Local post-header cookie I/O failed. Never store cookie data or exception text here.
        val cookiePersistenceFailed: Boolean = false,
    ) : ApiResult<Nothing>
}

fun classifyHttpStatus(status: Int): HttpKind = when (status) {
    in 200..299 -> HttpKind.OK
    401 -> HttpKind.AUTH_REQUIRED
    403 -> HttpKind.FORBIDDEN
    404 -> HttpKind.NOT_FOUND
    409 -> HttpKind.CONFLICT
    429 -> HttpKind.RATE_LIMITED
    in 400..499 -> HttpKind.CLIENT_ERROR
    in 500..599 -> HttpKind.SERVER_ERROR
    else -> HttpKind.UNKNOWN
}
