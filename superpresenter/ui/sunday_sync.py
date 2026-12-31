"""Schedule downloads on a worker and dispatch interactive results on Tk."""

import logging
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from superpresenter.services.sunday_playlist import SundayError, SundayLibrary, automatic_due, next_sunday, prague_now

logger = logging.getLogger(__name__)


class SundaySync:
    def __init__(self, win, update, offer, library=None):
        self.win, self.update, self.offer = win, update, offer
        self.library = library if library is not None else SundayLibrary()
        self.executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="sunday-playlist")
        self.future = self.executor.submit(self.library.cached)
        self.requested = self.running = None
        self.latest = None
        self.error = ""
        self.retry_after = 0
        self.timer = win.after(250, self.tick)

    def close(self):
        if self.timer is not None:
            self.win.after_cancel(self.timer)
            self.timer = None
        self.executor.shutdown(wait=False, cancel_futures=True)

    def status(self):
        if self.requested or self.running:
            return "Načítám potvrzený playlist…"
        parts = [self.error] if self.error else []
        if self.latest:
            downloaded = datetime.fromisoformat(self.latest["downloadedAt"])
            try:
                downloaded = downloaded.astimezone(ZoneInfo("Europe/Prague"))
            except ZoneInfoNotFoundError:
                pass
            day = datetime.fromisoformat(self.latest["sunday"])
            name = self.latest.get("eventName")
            term = f"{name}, {day:%d.%m.%Y}" if name else f"{day:%d.%m.%Y}"
            parts.append(f'Uloženo pro {term}, verze {self.latest["version"]} '
                         f'· staženo {downloaded:%d.%m. %H:%M}.')
        return " ".join(parts) or "Nedělní playlist zatím nebyl stažen."

    def manual(self):
        try:
            now = prague_now()
            self.requested = (now.date().isoformat(), next_sunday(now).isoformat())
        except ZoneInfoNotFoundError:
            self.error = "Pro český čas je potřeba balíček tzdata."
        self.update()

    def tick(self):
        # Schedule before calling UI callbacks, which can run nested event loops.
        self.timer = self.win.after(250 if self.future or self.requested else 1000, self.tick)
        if self.future is not None:
            if not self.future.done():
                return
            future, target = self.future, self.running
            self.future = self.running = None
            try:
                self.latest = future.result()
                self.error = ""
            except (SundayError, OSError) as exc:
                self.error = str(exc) if isinstance(exc, SundayError) else "Nedělní playlist se nepodařilo uložit."
            except Exception as exc:
                logger.error("Sunday playlist synchronization failed (%s)", type(exc).__name__)
                self.error = "Nedělní playlist se nepodařilo načíst."
            manual = target is not None and target == self.requested
            if manual:
                self.requested = None
            self.update()
            if manual:
                self.offer(self.latest, self.error)
            return

        try:
            now = prague_now()
        except ZoneInfoNotFoundError:
            return
        target = self.requested
        if target is None and time.monotonic() >= self.retry_after and automatic_due(now, self.latest):
            target = now.date().isoformat()
        if target is not None:
            self.running = target
            self.retry_after = time.monotonic() + 60
            if isinstance(target, tuple):
                start, sunday = target
                self.future = self.executor.submit(self.library.fetch, sunday, on_or_after=start)
            else:
                self.future = self.executor.submit(self.library.fetch, target)
            self.update()
