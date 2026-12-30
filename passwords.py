"""Password hashing. The real password is never stored."""
import hashlib
import hmac
import secrets


def _scramble(password: str, salt: bytes) -> bytes:
    # scrypt is slow on purpose, which makes guessing passwords expensive.
    return hashlib.scrypt(password.encode(), salt=salt, n=2**14, r=8, p=1)


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)  # random, so equal passwords get different hashes
    return f"{salt.hex()}:{_scramble(password, salt).hex()}"


def check_password(password: str, stored: str) -> bool:
    salt, expected = (bytes.fromhex(part) for part in stored.split(":"))
    return hmac.compare_digest(_scramble(password, salt), expected)
