"""Provider-neutral Ark contracts and fault-isolated orchestration.

Independent providers should implement discover(), capture(), verify(), and
restore(). The legacy Git mirror engine is retained for compatibility.
"""
from dataclasses import dataclass, field
from pathlib import Path
import re

NAME = re.compile(r"^[a-z][a-z0-9_-]{1,31}$")
SOURCE = re.compile(r"^[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+$")


@dataclass(frozen=True)
class Source:
    provider: str
    identifier: str
    label: str = ""
    metadata: dict = field(default_factory=dict)

    def __post_init__(self):
        if not NAME.fullmatch(self.provider) or not SOURCE.fullmatch(self.identifier):
            raise ValueError("Invalid Ark provider/source identifier")
        if any(part in (".", "..") for part in self.identifier.split("/")):
            raise ValueError("Unsafe Ark source identifier")

    @property
    def source_id(self):
        return self.provider + ":" + self.identifier


@dataclass(frozen=True)
class Result:
    source: Source
    status: str
    details: dict = field(default_factory=dict)

    def __post_init__(self):
        if self.status not in ("OK", "FAILED"):
            raise ValueError("Invalid result status")
        if not isinstance(self.details, dict):
            raise TypeError("Result details must be a dictionary")

    def report_row(self):
        return {"provider": self.source.provider, "repository": self.source.identifier,
                **self.details, "status": self.status}


class Provider:
    """A provider must not return OK before its copy is durably verified."""
    name = None

    def discover(self):
        raise NotImplementedError

    def capture(self, source, archive_root):
        raise NotImplementedError

    def verify(self, source, archive_root):
        raise NotImplementedError

    def restore(self, source, archive_root, destination):
        raise NotImplementedError("No verified restore implementation")


class Registry:
    def __init__(self):
        self._providers = {}

    def register(self, provider):
        if not isinstance(provider, Provider) or not NAME.fullmatch(str(provider.name)):
            raise ValueError("Invalid Ark provider")
        if provider.name in self._providers:
            raise ValueError("Duplicate Ark provider: " + provider.name)
        self._providers[provider.name] = provider
        return provider

    def names(self):
        return tuple(sorted(self._providers))

    def get(self, name):
        return self._providers[name]

    def capture(self, root, slice_spec, selected, on_result):
        """Return separate discovery and capture outcomes; caller owns locking."""
        rows, discovery = [], []
        for name in self.names():
            provider = self.get(name)
            try:
                sources = list(provider.discover())
                if any(not isinstance(item, Source) or item.provider != name
                       for item in sources):
                    raise ValueError("Provider emitted an invalid source")
                if len({s.source_id for s in sources}) != len(sources):
                    raise ValueError("Provider emitted duplicate source IDs")
                discovery.append({"provider": name, "status": "OK",
                                  "sources": len(sources)})
            except Exception as exc:
                discovery.append({"provider": name, "status": "FAILED",
                                  "note": type(exc).__name__ + ": " + str(exc)})
                continue
            for source in sources:
                if not selected(source.source_id, slice_spec):
                    continue
                try:
                    result = provider.capture(source, Path(root))
                    if not isinstance(result, Result) or result.source != source:
                        raise ValueError("Provider returned an invalid result")
                except Exception as exc:
                    result = Result(source, "FAILED",
                                    {"note": type(exc).__name__ + ": " + str(exc)})
                row = result.report_row()
                rows.append(row)
                on_result(row)
        return discovery, rows
