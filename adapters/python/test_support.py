"""Small shared helpers for native tests."""
from native_cleanup import retry_cleanup


def cleanup_temporary(temporary):
    """Allow up to 0.75 seconds for Windows to release fixture file locks."""
    retry_cleanup(temporary.cleanup)
