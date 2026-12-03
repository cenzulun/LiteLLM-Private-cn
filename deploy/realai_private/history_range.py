from fastapi import HTTPException

MAX_HISTORY_MINUTES = 30 * 24 * 60


def history_bounds(start_at, end_at):
    if start_at is None and end_at is None:
        return None
    if start_at is None or end_at is None or not 0 <= start_at < end_at <= 253402300799:
        raise HTTPException(422, "请填写有效的开始和结束时间，结束时间须晚于开始时间")
    if end_at - start_at > MAX_HISTORY_MINUTES * 60:
        raise HTTPException(422, "时间范围最长为 30 天")
    return start_at, end_at
