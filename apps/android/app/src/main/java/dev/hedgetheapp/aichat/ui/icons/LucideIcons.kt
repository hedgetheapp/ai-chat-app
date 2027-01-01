/*
 * Source: Lucide (ISC License), lucide-static 0.468.0, the icons directory.
 * https://registry.npmjs.org/lucide-static/-/lucide-static-0.468.0.tgz
 * Original 24-unit outlines; stroke width intentionally adapted from 2 to 1.75.
 * ISC License
 * 
 * Copyright (c) for portions of Lucide are held by Cole Bemis 2013-2022 as part of Feather (MIT). All other copyright (c) for Lucide are held by Lucide Contributors 2022.
 * 
 * Permission to use, copy, modify, and/or distribute this software for any
 * purpose with or without fee is hereby granted, provided that the above
 * copyright notice and this permission notice appear in all copies.
 * 
 * THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
 * WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
 * MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
 * ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
 * WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
 * ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
 * OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
 * 
 * Feather upstream notice (feathericons/feather v4.29.2/LICENSE):
 * The MIT License (MIT)
 * 
 * Copyright (c) 2013-2023 Cole Bemis
 * 
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 * 
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 * 
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
package dev.hedgetheapp.aichat.ui.icons

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.unit.dp

/** Pass tint/contentDescription at the Icon call site. Paths are parsed once per used icon. */
object LucideIcons {
    private fun vector(name: String, vararg paths: String): ImageVector =
        ImageVector.Builder(name = "Lucide.$name", defaultWidth = 24.dp, defaultHeight = 24.dp,
            viewportWidth = 24f, viewportHeight = 24f).apply {
            for (d in paths) {
                addPath(pathData = PathParser().parsePathString(d).toNodes(), fill = null,
                    stroke = SolidColor(Color.Black), strokeLineWidth = 1.75f,
                    strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round)
            }
        }.build()

    val Menu: ImageVector by lazy {
        vector("Menu",
            "M4 12L20 12",
            "M4 6L20 6",
            "M4 18L20 18",
        )
    }

    val Search: ImageVector by lazy {
        vector("Search",
            "M3 11a8 8 0 1 0 16 0a8 8 0 1 0 -16 0Z",
            "m21 21-4.3-4.3",
        )
    }

    val MessageSquare: ImageVector by lazy {
        vector("MessageSquare",
            "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z",
        )
    }

    val MessagesSquare: ImageVector by lazy {
        vector("MessagesSquare",
            "M14 9a2 2 0 0 1-2 2H6l-4 4V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2z",
            "M18 9h2a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-1",
        )
    }

    val Settings: ImageVector by lazy {
        vector("Settings",
            "M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z",
            "M9 12a3 3 0 1 0 6 0a3 3 0 1 0 -6 0Z",
        )
    }

    val SendHorizontal: ImageVector by lazy {
        vector("SendHorizontal",
            "M3.714 3.048a.498.498 0 0 0-.683.627l2.843 7.627a2 2 0 0 1 0 1.396l-2.842 7.627a.498.498 0 0 0 .682.627l18-8.5a.5.5 0 0 0 0-.904z",
            "M6 12h16",
        )
    }

    val Paperclip: ImageVector by lazy {
        vector("Paperclip",
            "M13.234 20.252 21 12.3",
            "m16 6-8.414 8.586a2 2 0 0 0 0 2.828 2 2 0 0 0 2.828 0l8.414-8.586a4 4 0 0 0 0-5.656 4 4 0 0 0-5.656 0l-8.415 8.585a6 6 0 1 0 8.486 8.486",
        )
    }

    val Mic: ImageVector by lazy {
        vector("Mic",
            "M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z",
            "M19 10v2a7 7 0 0 1-14 0v-2",
            "M12 19L12 22",
        )
    }

    val X: ImageVector by lazy {
        vector("X",
            "M18 6 6 18",
            "m6 6 12 12",
        )
    }

    val ChevronRight: ImageVector by lazy {
        vector("ChevronRight",
            "m9 18 6-6-6-6",
        )
    }

    val ChevronDown: ImageVector by lazy {
        vector("ChevronDown",
            "m6 9 6 6 6-6",
        )
    }

    val Users: ImageVector by lazy {
        vector("Users",
            "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2",
            "M5 7a4 4 0 1 0 8 0a4 4 0 1 0 -8 0Z",
            "M22 21v-2a4 4 0 0 0-3-3.87",
            "M16 3.13a4 4 0 0 1 0 7.75",
        )
    }

    val Reply: ImageVector by lazy {
        vector("Reply",
            "M9 17L4 12L9 7",
            "M20 18v-2a4 4 0 0 0-4-4H4",
        )
    }

    val Copy: ImageVector by lazy {
        vector("Copy",
            "M10 8H20A2 2 0 0 1 22 10V20A2 2 0 0 1 20 22H10A2 2 0 0 1 8 20V10A2 2 0 0 1 10 8Z",
            "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2",
        )
    }

    val TextSelect: ImageVector by lazy {
        vector("TextSelect",
            "M5 3a2 2 0 0 0-2 2",
            "M19 3a2 2 0 0 1 2 2",
            "M21 19a2 2 0 0 1-2 2",
            "M5 21a2 2 0 0 1-2-2",
            "M9 3h1",
            "M9 21h1",
            "M14 3h1",
            "M14 21h1",
            "M3 9v1",
            "M21 9v1",
            "M3 14v1",
            "M21 14v1",
            "M7 8L15 8",
            "M7 12L17 12",
            "M7 16L13 16",
        )
    }

    val Pin: ImageVector by lazy {
        vector("Pin",
            "M12 17v5",
            "M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z",
        )
    }

    val Sparkles: ImageVector by lazy {
        vector("Sparkles",
            "M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z",
            "M20 3v4",
            "M22 5h-4",
            "M4 17v2",
            "M5 18H3",
        )
    }

    val FileText: ImageVector by lazy {
        vector("FileText",
            "M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z",
            "M14 2v4a2 2 0 0 0 2 2h4",
            "M10 9H8",
            "M16 13H8",
            "M16 17H8",
        )
    }

    val Check: ImageVector by lazy {
        vector("Check",
            "M20 6 9 17l-5-5",
        )
    }

    val Plus: ImageVector by lazy {
        vector("Plus",
            "M5 12h14",
            "M12 5v14",
        )
    }

    val ArrowLeft: ImageVector by lazy {
        vector("ArrowLeft",
            "m12 19-7-7 7-7",
            "M19 12H5",
        )
    }

    val RefreshCw: ImageVector by lazy {
        vector("RefreshCw",
            "M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8",
            "M21 3v5h-5",
            "M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16",
            "M8 16H3v5",
        )
    }

    val TriangleAlert: ImageVector by lazy {
        vector("TriangleAlert",
            "m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3",
            "M12 9v4",
            "M12 17h.01",
        )
    }

    val Clock: ImageVector by lazy {
        vector("Clock",
            "M2 12a10 10 0 1 0 20 0a10 10 0 1 0 -20 0Z",
            "M12 6L12 12L16 14",
        )
    }

    val Square: ImageVector by lazy {
        vector("Square",
            "M5 3H19A2 2 0 0 1 21 5V19A2 2 0 0 1 19 21H5A2 2 0 0 1 3 19V5A2 2 0 0 1 5 3Z",
        )
    }

    val Folder: ImageVector by lazy {
        vector("Folder",
            "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z",
        )
    }

    val Archive: ImageVector by lazy {
        vector("Archive",
            "M3 3H21A1 1 0 0 1 22 4V7A1 1 0 0 1 21 8H3A1 1 0 0 1 2 7V4A1 1 0 0 1 3 3Z",
            "M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8",
            "M10 12h4",
        )
    }

    val Pencil: ImageVector by lazy {
        vector("Pencil",
            "M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z",
            "m15 5 4 4",
        )
    }

    val EllipsisVertical: ImageVector by lazy {
        vector("EllipsisVertical",
            "M11 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0Z",
            "M11 5a1 1 0 1 0 2 0a1 1 0 1 0 -2 0Z",
            "M11 19a1 1 0 1 0 2 0a1 1 0 1 0 -2 0Z",
        )
    }

    val GripVertical: ImageVector by lazy {
        vector("GripVertical",
            "M8 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0Z",
            "M8 5a1 1 0 1 0 2 0a1 1 0 1 0 -2 0Z",
            "M8 19a1 1 0 1 0 2 0a1 1 0 1 0 -2 0Z",
            "M14 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0Z",
            "M14 5a1 1 0 1 0 2 0a1 1 0 1 0 -2 0Z",
            "M14 19a1 1 0 1 0 2 0a1 1 0 1 0 -2 0Z",
        )
    }
}
