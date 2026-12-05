"""Extract plain text from a .docx by reading its word/document.xml.

A .docx is a zip; the text lives in one XML part. This prints paragraphs on
their own lines and leaves the file untouched.
"""
import re
import sys
import zipfile


def main() -> int:
    if len(sys.argv) < 2:
        print("usage: doc-read.py <file.docx>", file=sys.stderr)
        return 2
    target = sys.argv[1]
    try:
        with zipfile.ZipFile(target) as archive:
            xml = archive.read("word/document.xml").decode("utf-8", "replace")
    except KeyError:
        print("no word/document.xml in that docx", file=sys.stderr)
        return 1
    except (OSError, zipfile.BadZipFile) as error:
        print(str(error), file=sys.stderr)
        return 1

    xml = re.sub(r"<w:tab[^>]*/>", "\t", xml)
    xml = re.sub(r"<w:br[^>]*/>", "\n", xml)
    paragraphs = re.findall(r"<w:p\b.*?</w:p>", xml, flags=re.S)
    lines = []
    for paragraph in paragraphs:
        pieces = re.findall(r"<w:t\b[^>]*>(.*?)</w:t>", paragraph, flags=re.S)
        text = "".join(pieces)
        text = re.sub(r"<[^>]+>", "", text)
        text = (
            text.replace("&amp;", "&")
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&quot;", '"')
            .replace("&apos;", "'")
        )
        lines.append(text)
    print("\n".join(lines).strip())
    return 0


if __name__ == "__main__":
    sys.exit(main())
