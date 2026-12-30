package dev.hedgetheapp.aichat.ui.frame

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ProjectMembersSheetTest {
    // U-23 R4 必須17: 編成の書き込み中は「完了」・閉じる・戻る (Dialog の
    // dismiss) の全経路を止める。保存完了前に閉じると、会話側の再取得が
    // サーバー反映より先に旧一覧を取得し、変更前の一覧で送信が再開する。
    @Test fun closeIsBlockedWhileWriteIsBusy() {
        assertFalse(sheetCloseAllowed(busy = true))
    }

    @Test fun closeIsAllowedWhenIdle() {
        assertTrue(sheetCloseAllowed(busy = false))
    }
}
