import React from "react";
import { Box, Text } from "ink";
import { renderMarkdown, type Span } from "./markdown.js";

function Spans({ spans, dim }: { spans: Span[]; dim?: boolean }): React.JSX.Element {
  return (
    <Text dimColor={dim} wrap="wrap">
      {spans.map((s, i) =>
        s.code ? (
          <Text key={i} color="cyan">
            {s.text}
          </Text>
        ) : (
          <Text key={i} bold={s.bold}>
            {s.text}
          </Text>
        ),
      )}
    </Text>
  );
}

/** A secretary reply drawn with light Markdown. */
export function Markdown({ text, dim }: { text: string; dim?: boolean }): React.JSX.Element {
  const lines = renderMarkdown(text);
  return (
    <Box flexDirection="column">
      {lines.map((line, i) => {
        if (line.kind === "blank") return <Text key={i}> </Text>;
        if (line.kind === "bullet") {
          return (
            <Box key={i} paddingLeft={line.indent}>
              <Text dimColor={dim} color="green">
                {line.marker}{" "}
              </Text>
              <Spans spans={line.spans} dim={dim} />
            </Box>
          );
        }
        return (
          <Box key={i} paddingLeft={line.indent}>
            <Spans spans={line.spans} dim={dim} />
          </Box>
        );
      })}
    </Box>
  );
}
