package dev.hedgetheapp.aichat.ui.session

import android.content.Context
import dev.hedgetheapp.aichat.background.ScheduledOutbox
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
    internal val notesApi: dev.hedgetheapp.aichat.ui.notes.NotesApi by lazy {
        dev.hedgetheapp.aichat.ui.notes.NotesApi(apiClient)
    }
    // One-shot request to open a note (e.g. from a note chip in a message bubble).
    // The notes screen consumes and clears it.
    val noteOpenRequest = kotlinx.coroutines.flow.MutableStateFlow<String?>(null)
    // Project roster (assignment) changes, by project ID. The header's member
    // editor emits on close; conversation surfaces re-read their roster so a
    // change made in the editor never leaves a stale recipient list behind.
    val projectRosterChanges =
        kotlinx.coroutines.flow.MutableSharedFlow<String>(extraBufferCapacity = 64)
    fun notifyProjectRosterChanged(projectId: String) {
        projectRosterChanges.tryEmit(projectId)
    }
    val tasksApi: TasksApi by lazy { TasksApi(apiClient) }
    // S16 proposal-card state (selection / pending operation / per-item
    // results) lives at process scope so it survives conversation recreation.
    internal val proposalApplyStore by lazy {
        // Sends run on the process scope, so leaving the conversation
        // screen cannot cancel an in-flight apply.
        dev.hedgetheapp.aichat.ui.tasks.ProposalApplyStore(appScope)
    }
    // Outcome-unknown quick-add requests also live at process scope, so
    // they survive tasks-screen recreation and are never overwritten by
    // a later add.
    internal val quickAddStore by lazy {
        dev.hedgetheapp.aichat.ui.tasks.QuickAddStore()
    }
    internal val boardWriteGuard = dev.hedgetheapp.aichat.ui.board.BoardWriteGuard()
    val webSyncClient: WebSyncClient by lazy { WebSyncClient(apiClient) }
    private val outboxDatabase: OutboxDatabase = OutboxDatabase.open(appContext)
    private val messageSender by lazy {
        dev.hedgetheapp.aichat.ui.outbox.ApiMessageSender(conversationApi)
    }
    private val engine: OutboxEngine = OutboxEngine(
        outboxDatabase.outbox(),
        MessageSender { row -> messageSender.send(row) },
        appScope,
    )
    internal val outboxSchedule = OutboxWorkSchedule(
        appContext, engine, outboxDatabase.outbox(),
    )

    internal val outboxEngine = ScheduledOutbox(engine, outboxSchedule)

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
            currentAuthGeneration = engine::currentAuthGeneration,
            onRelogin = engine::notifyReloginSuccess,
            afterOutboxRelogin = {
                // FIX-B: after a successful sign-in, let WebSync re-verify the
                // session through its typed check before reconnecting.
                webSyncClient.resumeAfterAuthentication()
            },
            onLogout = { engine.notifyLogout() },
        )
    }
}
