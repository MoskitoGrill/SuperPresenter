import re


def version_hint(filename):
    match = re.search(r'(?:[_ ()-]+)(suchdol|new)[_ ]+version\)?(?:\.xml)?$', filename, re.I)
    if not match:
        return ""
    return "Suchdol" if match[1].lower() == "suchdol" else "Nová verze"


def versioned_title(song, filename="", default=False):
    label = song.attributes.get("song-version") or version_hint(filename)
    if not label and default:
        label = "Výchozí"
    title = song.attributes.get("song-family-title") or song.title
    title = re.sub(r'\s*(?:[-–—]\s*new version|\(suchdol version\))$', '', title, flags=re.I)
    return f"{title} ({label})" if label else title
