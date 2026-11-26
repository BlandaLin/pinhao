"""Remove private staging directories after Windows releases pending handles."""
from contextlib import contextmanager
import os
import tempfile
import time

_WINDOWS = os.name == 'nt'


def retry_cleanup(remove, primary_error=None):
    for attempt in range(6):
        try:
            remove()
            return
        except OSError as error:
            if not _WINDOWS or getattr(error, 'winerror', None) not in (32, 145) or attempt == 5:
                if primary_error is not None:
                    raise primary_error from error
                raise
            time.sleep(0.05 * (attempt + 1))


@contextmanager
def temporary_directory(**options):
    directory = tempfile.TemporaryDirectory(**options)
    try:
        yield directory.name
    except BaseException as error:
        retry_cleanup(directory.cleanup, error)
        raise
    else:
        retry_cleanup(directory.cleanup)
