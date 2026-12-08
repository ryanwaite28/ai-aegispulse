"""HTML to text with selectolax (FR-DOC-02): scripts, styles and other non-content elements are removed, block
elements end a line, and no markup is kept. Whitespace is tidied later by the domain's ``normalize``."""

from selectolax.lexbor import LexborHTMLParser

_NOT_CONTENT = ["script", "style", "noscript", "template", "head", "iframe", "object", "svg"]
_BLOCKS = (
    "address,article,aside,blockquote,br,dd,div,dl,dt,fieldset,figcaption,figure,footer,form,h1,h2,h3,h4,h5,h6,"
    "header,hr,li,main,nav,ol,p,pre,section,table,tr,ul"
)
_CELLS = "td,th"


def html_text(data: bytes) -> str:
    tree = LexborHTMLParser(data)
    tree.strip_tags(_NOT_CONTENT)
    for node in tree.css(_BLOCKS):
        node.insert_after("\n")
    for node in tree.css(_CELLS):
        node.insert_after(" ")
    body = tree.body
    return "" if body is None else body.text(separator="")
