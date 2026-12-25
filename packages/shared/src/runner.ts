/**
 * ランナーのオンライン判定窓（秒）の正本（W-9 で一元化）。
 * 以前は Worker `runner-status.ts`／Worker `board/routes.ts`／Web `frame/runner-status.ts`
 * の3か所に同値 150 が複写されていた。Web 側は応答の online_window_sec が
 * この値と一致しない場合に表示を弾くため、値のズレは表示破損に直結する。
 * 値を変える場合はここだけを変更すること。
 */
export const ONLINE_WINDOW_SEC = 150;
