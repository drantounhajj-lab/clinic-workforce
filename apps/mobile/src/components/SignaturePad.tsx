import { useRef, useState } from "react";
import { type GestureResponderEvent, StyleSheet, Text, View } from "react-native";
import Svg, { Path } from "react-native-svg";
import { colors, radius } from "../theme";

// Signatures are stored as SVG path data in a 300 x 120 box, whatever the screen size.
const W = 300;
const H = 120;

/**
 * Finger signature. Calls onChange with the path data ("M x y L x y ..."), or "" when cleared.
 * onActive tells the parent to stop scrolling while the finger is down. To clear, remount it (change its key).
 */
export function SignaturePad({ value, onChange, onActive, hint }: { value: string; onChange: (d: string) => void; onActive?: (on: boolean) => void; hint: string }) {
  const [d, setD] = useState(value);
  // The drawing and the box size, updated while the finger moves; the state only redraws it.
  const live = useRef({ path: value, width: W, height: H });

  const point = (e: GestureResponderEvent) => {
    const px = Math.max(0, Math.min(W, (e.nativeEvent.locationX / live.current.width) * W));
    const py = Math.max(0, Math.min(H, (e.nativeEvent.locationY / live.current.height) * H));
    return `${px.toFixed(1)} ${py.toFixed(1)}`;
  };
  const end = () => {
    onActive?.(false);
    onChange(live.current.path);
  };

  return (
    <View
      style={styles.box}
      accessibilityLabel={hint}
      onLayout={(e) => {
        live.current.width = e.nativeEvent.layout.width || W;
        live.current.height = e.nativeEvent.layout.height || H;
      }}
      onStartShouldSetResponder={() => true}
      onMoveShouldSetResponder={() => true}
      onResponderTerminationRequest={() => false}
      onResponderGrant={(e) => {
        onActive?.(true);
        live.current.path = `${live.current.path}${live.current.path ? " " : ""}M ${point(e)}`;
        setD(live.current.path);
      }}
      onResponderMove={(e) => {
        live.current.path = `${live.current.path} L ${point(e)}`;
        setD(live.current.path);
      }}
      onResponderRelease={end}
      onResponderTerminate={end}
    >
      <Svg width="100%" height="100%" viewBox={`0 0 ${W} ${H}`} pointerEvents="none">
        {d ? <Path d={d} stroke={colors.ink} strokeWidth={2.5} fill="none" strokeLinecap="round" strokeLinejoin="round" /> : null}
      </Svg>
      {!d && (
        <Text style={styles.hint} pointerEvents="none">
          {hint}
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { width: "100%", aspectRatio: W / H, borderWidth: 1, borderColor: colors.line, borderRadius: radius.md, backgroundColor: colors.surface, overflow: "hidden" },
  hint: { position: "absolute", alignSelf: "center", top: "42%", color: colors.muted, fontSize: 13 },
});
