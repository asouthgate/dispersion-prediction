import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi import HTTPException

from routers import pipeline
from schemas.pipeline import PipelineRequest


def _request():
    return PipelineRequest(roost={"lng": -3.589, "lat": 50.559, "radiusMeters": 500})


def test_unregistered_task_fails_before_reserving_a_job(monkeypatch):
    monkeypatch.setattr(pipeline, "run_pipeline_task", lambda: None)
    get_redis = Mock()
    monkeypatch.setattr(pipeline, "get_redis", get_redis)

    with pytest.raises(RuntimeError, match="Celery task is not registered"):
        asyncio.run(pipeline.start_resistance(_request(), "test-token"))

    get_redis.assert_not_called()


def test_uncertain_publish_keeps_job_lock(monkeypatch, tmp_path):
    redis = AsyncMock()
    redis.get.return_value = None
    redis.scard.return_value = 0
    monkeypatch.setattr(pipeline, "get_redis", lambda: redis)
    monkeypatch.setattr(pipeline, "_create_work_dir", lambda _: str(tmp_path))
    publish = Mock(side_effect=ConnectionError("broker connection lost"))
    monkeypatch.setattr(pipeline, "run_pipeline_task", SimpleNamespace(apply_async=publish))

    with pytest.raises(ConnectionError, match="broker connection lost"):
        asyncio.run(pipeline.start_resistance(_request(), "test-token"))

    job_id = publish.call_args.kwargs["task_id"]
    redis.set.assert_any_await("job:by_token:test-token", job_id, ex=pipeline.JOB_TOKEN_TTL_SECONDS)
    redis.sadd.assert_awaited_once_with("jobs:inflight", job_id)
    redis.delete.assert_not_awaited()
    redis.srem.assert_not_awaited()
    redis.eval.assert_not_awaited()

    redis.get.return_value = job_id
    monkeypatch.setattr(pipeline, "AsyncResult", lambda *args, **kwargs: SimpleNamespace(state="PENDING"))
    with pytest.raises(HTTPException) as blocked:
        asyncio.run(pipeline.start_resistance(_request(), "test-token"))
    assert blocked.value.status_code == 409
    publish.assert_called_once()


def test_capacity_prunes_expired_submissions_and_keeps_active_jobs(monkeypatch):
    redis = AsyncMock()
    redis.scard.side_effect = [3, 2]
    redis.smembers.return_value = {"expired", "queued", "running"}
    redis.exists.side_effect = lambda key: key == "job:token:queued"
    monkeypatch.setattr(pipeline, "MAX_INFLIGHT_JOBS", 3)
    monkeypatch.setattr(pipeline, "AsyncResult", lambda job_id, **kwargs: SimpleNamespace(
        state="STARTED" if job_id == "running" else "PENDING",
    ))

    asyncio.run(pipeline._check_inflight_capacity(redis))

    redis.srem.assert_awaited_once_with("jobs:inflight", "expired")
