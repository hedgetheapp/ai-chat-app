package dev.hedgetheapp.aichat.ui.session

import android.content.Context
import dev.hedgetheapp.aichat.BuildConfig
import dev.hedgetheapp.aichat.core.network.*
import dev.hedgetheapp.aichat.core.outbox.OutboxDatabase
import dev.hedgetheapp.aichat.core.outbox.OutboxEngine
import dev.hedgetheapp.aichat.core.session.CfAccessStore
import dev.hedgetheapp.aichat.core.session.EncryptedCfAccessStore
import dev.hedgetheapp.aichat.core.session.CookieStore
import dev.hedgetheapp.aichat.core.session.EncryptedCookieStore
import dev.hedgetheapp.aichat.core.sync.WebSyncClient
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob

class AppServices(context: Context) {
    private val appContext = context.applicationContext
    val appScope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    val cookieStore: CookieStore = EncryptedCookieStore(appContext)
    val cfAccessStore: CfAccessStore = EncryptedCfAccessStore(appContext)
    val apiClient: ApiClient = ApiClient(BuildConfig.API_BASE_URL, cookieStore, cfAccessStore)
    val authApi: AuthApi = AuthApi(apiClient)
    val sessionApi: TypedSessionApi = TypedSessionApi(apiClient)
    val conversationApi: ConversationApi = ConversationApi(apiClient)
    val projectsApi: ProjectsApi = ProjectsApi(apiClient)
    val boardJobsApi: BoardJobsApi = BoardJobsApi(apiClient)
    internal val boardWriteGuard = dev.hedgetheapp.aichat.ui.board.BoardWriteGuard()
    val webSyncClient: WebSyncClient = WebSyncClient(apiClient)
    val outboxDatabase: OutboxDatabase = OutboxDatabase.open(appContext)
    val outboxEngine: OutboxEngine = OutboxEngine(
        outboxDatabase.outbox(),
        dev.hedgetheapp.aichat.ui.outbox.ApiMessageSender(conversationApi),
        appScope,
    )
    init { outboxEngine.start() }

    // The UI coordinator shares the process job but serializes transitions on Main.
    // In-flight sign-in/sign-out survives an Activity replacement. No view is retained.
    internal val sessionHolder: SessionHolder by lazy {
        SessionHolder(
            scope = CoroutineScope(appScope.coroutineContext + Dispatchers.Main.immediate),
            signIn = authApi::signInEmail,
            fetchSession = sessionApi::session,
            signOutFn = {
                val reply = authApi.signOut() // local cookie cleared by AuthApi.finally
                if (reply is ApiResult.Err && reply.kind != HttpKind.AUTH_REQUIRED)
                    throw IllegalStateException("Remote sign-out was not confirmed")
            },
            currentAuthGeneration = outboxEngine::currentAuthGeneration,
            onRelogin = outboxEngine::notifyReloginSuccess,
            afterOutboxRelogin = {
                // FIX-B: after a successful sign-in, let WebSync re-verify the
                // session through its typed check before reconnecting.
                webSyncClient.resumeAfterAuthentication()
            },
            onLogout = { outboxEngine.notifyLogout() },
        )
    }
}
