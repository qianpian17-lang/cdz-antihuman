from collections import deque
from dataclasses import dataclass
from typing import Callable, Deque


@dataclass
class Job:
    id: str
    payload: dict
    priority: int = 0


class InMemoryTaskQueue:
    def __init__(self) -> None:
        self._queue: Deque[Job] = deque()

    def enqueue(self, job: Job) -> None:
        self._queue.append(job)

    def drain(self, handler: Callable[[Job], None]) -> int:
        processed = 0
        while self._queue:
            handler(self._queue.popleft())
            processed += 1
        return processed
