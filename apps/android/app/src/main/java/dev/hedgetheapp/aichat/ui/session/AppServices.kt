package dev.hedgetheapp.aichat.ui.session

import android.content.Context
import dev.hedgetheapp.aichat.background.OutboxWorkSchedule
import dev.hedgetheapp.aichat.core.outbox.MessageSender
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

class AppServices(context: Context, startEngineOnCreate: Boolean = true) {
    private val appContext = context.applicationContext
    val appScope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    val cookieStore: CookieStore by lazy { EncryptedCookieStore(appContext) }
    val cfAccessStore: CfAccessStore by lazy { EncryptedCfAccessStore(appContext) }
    val apiClient: ApiClient by lazy { ApiClient(BuildConfig.API_BASE_URL, cookieStore, cfAccessStore) }
    val authApi: AuthApi by lazy { AuthApi(apiClient) }
    val sessionApi: TypedSessionApi by lazy { TypedSessionApi(apiClient) }
    val conversationApi: ConversationApi by lazy { ConversationApi(apiClient) }
    val projectsApi: ProjectsApi by lazy { ProjectsApi(apiClient) }
    val boardJobsApi: BoardJobsApi by lazy { BoardJobsApi(apiClient) }
    internal val boardWriteGuard = dev.hedgetheapp.aichat.ui.board.BoardWriteGuard()
    val webSyncClient: WebSyncClient by lazy { WebSyncClient(apiClient) }
    val outboxDatabase: OutboxDatabase = OutboxDatabase.open(appContext)
    private val messageSender by lazy {
        dev.hedgetheapp.aichat.ui.outbox.ApiMessageSender(conversationApi)
    }
    val outboxEngine: OutboxEngine = OutboxEngine(
        outboxDatabase.outbox(),
        MessageSender { row -> messageSender.send(row) },
        appScope,
    )
    internal val outboxSchedule = OutboxWorkSchedule(
        appContext, outboxEngine, outboxDatabase.outbox(),
    )

    init {
        if (startEngineOnCreate) outboxEngine.start()
        outboxSchedule.observeIn(appScope)
    }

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
