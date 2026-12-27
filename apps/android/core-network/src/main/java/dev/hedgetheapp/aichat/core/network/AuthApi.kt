package dev.hedgetheapp.aichat.core.network

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

class AuthApi(private val client: ApiClient) {
    suspend fun signInEmail(email: String, password: String): ApiResult<JsonElement> =
        client.postJson("/api/auth/sign-in/email", buildJsonObject {
            put("email", email)
            put("password", password)
        })

    suspend fun getSession(): ApiResult<JsonElement> = client.getJson("/api/auth/get-session")

    suspend fun signOut(): ApiResult<JsonElement> = try {
        client.postJson("/api/auth/sign-out", null)
    } finally {
        client.clearSession()
    }
}
