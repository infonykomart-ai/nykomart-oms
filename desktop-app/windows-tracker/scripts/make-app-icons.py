"""Build the desktop app icon and logo from the company logo.

Source: public/nykomartlogo.png (repo root).
Output:
  desktop-app/windows-tracker/NYKOMART.Tracker.App/Assets/logo.png  (512x512)
  desktop-app/windows-tracker/NYKOMART.Tracker.App/Assets/app.ico   (multi-size)

Run from anywhere:  python desktop-app/windows-tracker/scripts/make-app-icons.py
Requires Pillow (PIL). The source is centre-cropped to a square first so the
circle in the logo stays round.
"""
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parents[3]
SOURCE = ROOT / "public" / "nykomartlogo.png"
ASSETS = ROOT / "desktop-app" / "windows-tracker" / "NYKOMART.Tracker.App" / "Assets"


def main() -> None:
    if not SOURCE.exists():
        raise SystemExit(f"Source logo not found: {SOURCE}")
    ASSETS.mkdir(parents=True, exist_ok=True)

    image = Image.open(SOURCE).convert("RGB")
    width, height = image.size
    side = min(width, height)
    left = (width - side) // 2
    top = (height - side) // 2
    square = image.crop((left, top, left + side, top + side))

    logo = square.resize((512, 512), Image.LANCZOS)
    logo_path = ASSETS / "logo.png"
    logo.save(logo_path, optimize=True)
    print(f"Wrote {logo_path} ({logo_path.stat().st_size} bytes)")

    icon_path = ASSETS / "app.ico"
    square.resize((256, 256), Image.LANCZOS).save(
        icon_path,
        format="ICO",
        sizes=[(16, 16), (20, 20), (24, 24), (32, 32), (40, 40),
               (48, 48), (64, 64), (128, 128), (256, 256)],
    )
    print(f"Wrote {icon_path} ({icon_path.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
