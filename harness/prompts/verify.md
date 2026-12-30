TEST REQUEST from the investigator, which cannot read the code. It saved the behavioral diagram
below, `{{NAME}}`, as the path it believes creates a vulnerability. Test it against the code: read
the code again where you need to.

Reply in plain text, without saving any view:
- for each step of the diagram: HOLDS, DOES NOT HOLD or CANNOT TELL, with the file path, line and
  the exact code that shows it;
- any guard, bounds check, size or lifetime on the path that the diagram misses;
- a last line: `Overall: confirmed`, `Overall: refuted` or `Overall: partly confirmed`.

{{DIAGRAM}}
