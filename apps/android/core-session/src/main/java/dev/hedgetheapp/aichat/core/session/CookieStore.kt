package dev.hedgetheapp.aichat.core.session

interface CookieStore {
    suspend fun load(host: String): Map<String, String>
    suspend fun save(host: String, cookies: Map<String, String>)
    suspend fun clear(host: String)
}
