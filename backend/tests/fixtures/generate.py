"""Build the slide deck, narrated video, subtitles and WebM still in the backend image."""

import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

from pikepdf import Dictionary, Name, Pdf
from PIL import Image, ImageDraw, ImageFont

from app.shared.pdf import open_pdf

HERE = Path(__file__).resolve().parent
PAGE_SECONDS = 45
RATE = 8000

# Each paragraph supplies the cues for one slide.
SCRIPT = [
    """Imagine two rooftops.
We have one solar panel.
It fits on either roof.
Call them east and west.
Each morning we choose one.
We leave it there all day.
At dusk we check the battery.
A full charge earns one point.
Anything less earns zero.
We record that single result.
The other roof stays empty.
Its reward remains unknown.
Clouds change from day to day.
One sunny day proves little.
Our goal is simple.
Collect many full charges.
Which roof should we try?
This is a bandit problem.""",
    """Start with a small trial.
Alternate the two roofs.
Give each roof four days.
Read the dots from left to right.
A solid dot means success.
A ring means failure.
Look at the east roof.
Three days gave full charges.
One day fell short.
Now look at the west roof.
Two days gave full charges.
Two days fell short.
Divide wins by trials.
East scores three quarters.
West scores one half.
East leads by a quarter.
Can we trust that lead?
Four trials leave some doubt.""",
    """Let us update the totals.
Try the east roof again.
Suppose the battery falls short.
Record a zero for today.
The count rises to five.
The wins stay at three.
Divide three by five.
The new rate is sixty percent.
The west rate stays the same.
Why leave it alone?
We only measured the east.
Now try the west roof.
This time we earn one point.
West has three wins too.
Both roofs have five trials.
Their rates are now equal.
The early lead has vanished.
How should we break the tie?""",
    """Here is one simple rule.
Flip a coin for ties.
Otherwise roll a ten sided die.
On one we explore.
Pick a roof at random.
Both choices remain possible.
On other rolls we exploit.
Choose the current leader.
Even a leader can fail.
Keep updating the counts.
Try ten more mornings.
Log every choice and result.
Count the full charges.
Then change the rule.
Explore on two rolls instead.
Repeat over many trials.
Compare the average totals.""",
]


def illustration(page_number):
    # Two uncompressed RGB illustrations keep PDF.js above its two-chunk range threshold.
    image = Image.new("RGB", (340, 140), "#e3f3f6")
    draw = ImageDraw.Draw(image)
    if page_number == 1:
        draw.ellipse((144, 12, 196, 64), fill="#ffbc51")
        for x, color in [(22, "#17827a"), (202, "#25528a")]:
            draw.rectangle((x, 87, x + 116, 139), fill="white")
            draw.polygon([(x - 10, 87), (x + 58, 35), (x + 126, 87)], fill=color)
            draw.rectangle((x + 42, 102, x + 74, 139), fill=color)
    else:
        for y, outcomes, color in [(38, "1101", "#17827a"), (102, "0110", "#25528a")]:
            for x, result in zip(range(50, 300, 80), outcomes, strict=True):
                draw.ellipse(
                    (x - 20, y - 20, x + 20, y + 20), fill=color if result == "1" else None, outline=color, width=4
                )
    return image


def slides(directory):
    topics = [
        (
            "Two roofs, one panel",
            "Which roof will charge the battery more often?",
            "Choose one roof each day. Only its reward is visible.",
            "Full battery = 1 point     /     Partial charge = 0 points",
        ),
        (
            "Eight trial days",
            "East is the top row. West is the bottom row.",
            "East leads by 0.25 after four trials on each roof.",
            "A small sample can hide a better choice.",
        ),
        (
            "A change in the lead",
            "Day 9: east fails. Day 10: west succeeds.",
            "Update the counts for the chosen roof only.",
            "Both rates are now 3 / 5 = 0.60. The roofs are tied.",
        ),
        (
            "A little exploration",
            "Use a fair ten-sided die when the rates differ.",
            "Break ties with a fair coin. Record the next reward.",
            "Try exploring on two rolls. Compare total charges.",
        ),
    ]
    ink = "0.08 0.18 0.29"
    teal = "0.04 0.42 0.40"
    commands = []

    def line(y, text, size=19, x=48, color=ink, font="helv"):
        # Liberation Sans has the same character widths as Helvetica.
        style = "Bold" if font == "hebo" else "Regular"
        if ImageFont.truetype(f"LiberationSans-{style}.ttf", size).getlength(text) > 612 - x:
            raise ValueError(text)
        data = text.encode("cp1252").hex()
        commands.append(f"BT /{font} {size} Tf {color} rg {x} {792 - y} Td <{data}> Tj ET")

    def rule(y, width=1):
        commands.append(f"{teal} RG {width} w 48 {792 - y} m 564 {792 - y} l S")

    pdf = HERE / "sample-slides.pdf"
    with Pdf.new() as doc:
        fonts = Dictionary()
        for key, name in [("/helv", "/Helvetica"), ("/hebo", "/Helvetica-Bold")]:
            fonts[key] = doc.make_indirect(
                Dictionary(Type=Name.Font, Subtype=Name.Type1, BaseFont=Name(name), Encoding=Name.WinAnsiEncoding)
            )
        for index, (title, question, summary, exercise) in enumerate(topics, 1):
            page = doc.add_blank_page(page_size=(612, 792))
            page.Resources.Font = fonts
            commands.clear()
            line(70, f"BANDIT EXPERIMENT    /    0{index}", 15, color=teal, font="hebo")
            line(146, title, 36, font="hebo")
            line(192, question)
            if index <= 2:
                image = illustration(index)
                picture = doc.make_stream(
                    image.tobytes(),
                    Type=Name.XObject,
                    Subtype=Name.Image,
                    Width=image.width,
                    Height=image.height,
                    BitsPerComponent=8,
                    ColorSpace=Name.DeviceRGB,
                )
                page.Resources.XObject = Dictionary(Picture=picture)
                height = 516 * image.height / image.width
                commands.append(f"q 516 0 0 {height:.4f} 48 {435.5 - height / 2:.4f} cm /Picture Do Q")
                if index == 1:
                    line(499, "EAST", x=145, color=teal)
                    line(499, "WEST", x=416)
                else:
                    line(499, "East: 3 / 4 = 0.75       West: 2 / 4 = 0.50", color=teal)
            elif index == 3:
                rows = [("Roof", "Wins", "Trials", "Rate"), ("East", "3", "5", "0.60"), ("West", "3", "5", "0.60")]
                for row, values in enumerate(rows):
                    y = 280 + row * 67
                    for col, value in enumerate(values):
                        line(y, value, x=60 + col * 130, font="hebo" if row == 0 else "helv")
                    rule(y + 15)
                line(499, "Estimated rate = wins / trials", 24, color=teal)
            else:
                line(290, "Roll 1      /    Explore", 26, color=teal)
                line(330, "Choose either roof with equal probability.")
                line(408, "Roll 2-10  /    Exploit", 26, color=teal)
                line(448, "Choose the roof with the higher estimated rate.")
                line(509, "P(explore) = 1 / 10 = 0.10", 24, color=teal)
            line(608, summary)
            line(662, exercise)
            rule(714, 2)
            line(746, "FIELD NOTES     /     SOLAR POWER", 13, color=teal)
            page.Contents = doc.make_stream("\n".join(commands).encode("ascii"))
        doc.save(pdf, compress_streams=False, deterministic_id=True)
    if pdf.stat().st_size <= 2 * 65536:
        raise ValueError("PDF too small for PDF.js range requests")
    with open_pdf(pdf) as deck:
        for index in range(deck.page_count):
            deck.render(index, scale=1).save(directory / f"{index + 1}.png")


def ffmpeg(*args):
    return subprocess.run(["ffmpeg", "-v", "error", "-y", *args], check=True, stdout=subprocess.PIPE).stdout


def stamp(ms):
    return f"00:{ms // 60000:02}:{ms // 1000 % 60:02}.{ms % 1000:03}"


def lecture(directory):
    # Mono 16-bit PCM lets each cue start exactly on its subtitle timestamp.
    bytes_per_ms = RATE * 2 // 1000
    audio = bytearray()
    cues = ["WEBVTT\n"]
    for page, paragraph in enumerate(SCRIPT):
        lines = paragraph.splitlines()
        for index, text in enumerate(lines, 1):
            start = len(audio) // bytes_per_ms
            end = page * PAGE_SECONDS * 1000 + index * PAGE_SECONDS * 1000 // len(lines)
            cues.append(f"{len(cues)}\n{stamp(start)} --> {stamp(end)}\n{text}\n")
            speech = ffmpeg("-f", "lavfi", "-i", f"flite=text='{text}':voice=kal", "-ar", str(RATE), "-f", "s16le", "-")
            length = (end - start) * bytes_per_ms
            if len(speech) > length:
                raise ValueError(f"Cue {len(cues) - 1} too long: {text}")
            audio.extend(speech.ljust(length, b"\0"))
    (HERE / "sample-lecture.vtt").write_text("\n".join(cues), encoding="utf-8")
    narration = directory / "speech.pcm"
    narration.write_bytes(audio)
    video = HERE / "sample-lecture.mp4"
    ffmpeg(
        "-framerate",
        f"1/{PAGE_SECONDS}",
        "-i",
        directory / "%d.png",
        "-f",
        "s16le",
        "-ar",
        str(RATE),
        "-i",
        narration,
        "-vf",
        "fps=1,scale=408:528",
        "-c:v",
        "libx264",
        "-threads",
        "1",
        "-pix_fmt",
        "yuv420p",
        "-g",
        str(PAGE_SECONDS),
        "-crf",
        "30",
        "-c:a",
        "aac",
        "-aac_coder",
        "fast",
        "-b:a",
        "7k",
        # A video frame can wait for a full slide of audio. Interleave by timestamps alone.
        "-max_interleave_delta",
        "0",
        "-movflags",
        "+faststart",
        video,
    )
    if video.stat().st_size > 300_000:
        raise ValueError(f"MP4 exceeds 300 KB: {video.stat().st_size} bytes")


if __name__ == "__main__":
    with TemporaryDirectory() as tmp:
        slides(Path(tmp))
        lecture(Path(tmp))
    ffmpeg("-ss", "2", "-i", HERE / "sample-video-5s.webm", "-frames:v", "1", HERE / "sample-video-frame-00-02.jpg")
