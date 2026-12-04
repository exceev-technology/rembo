import 'dart:io';
import 'dart:typed_data';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:record/record.dart';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  testWidgets('native microphone records AAC, cancels and plays a WAV reply', (
    tester,
  ) async {
    final recorder = AudioRecorder();
    final directory = await Directory.systemTemp.createTemp(
      'rembo-audio-test-',
    );
    addTearDown(() async {
      await recorder.dispose();
      await directory.delete(recursive: true);
    });
    expect(await recorder.hasPermission(), isTrue);
    final path = '${directory.path}/voice.m4a';
    await recorder.start(
      const RecordConfig(encoder: AudioEncoder.aacLc, numChannels: 1),
      path: path,
    );
    await Future<void>.delayed(const Duration(seconds: 2));
    expect(await recorder.isRecording(), isTrue);
    expect(await recorder.stop(), path);
    final bytes = await File(path).readAsBytes();
    expect(bytes.length, greaterThan(44));
    expect(String.fromCharCodes(bytes.sublist(4, 8)), 'ftyp');
    expect(await recorder.isRecording(), isFalse);

    final cancelled = '${directory.path}/cancelled.m4a';
    await recorder.start(const RecordConfig(), path: cancelled);
    await Future<void>.delayed(const Duration(seconds: 1));
    await recorder.cancel();
    expect(await recorder.isRecording(), isFalse);
    expect(await File(cancelled).exists(), isFalse);

    // Same mono PCM WAV container returned by the server, with silence.
    final wav = Uint8List(44 + 24000 * 2);
    final header = ByteData.sublistView(wav);
    void tag(int offset, String value) => wav.setAll(offset, value.codeUnits);
    tag(0, 'RIFF');
    header.setUint32(4, wav.length - 8, Endian.little);
    tag(8, 'WAVEfmt ');
    header.setUint32(16, 16, Endian.little);
    header.setUint16(20, 1, Endian.little);
    header.setUint16(22, 1, Endian.little);
    header.setUint32(24, 24000, Endian.little);
    header.setUint32(28, 48000, Endian.little);
    header.setUint16(32, 2, Endian.little);
    header.setUint16(34, 16, Endian.little);
    tag(36, 'data');
    header.setUint32(40, wav.length - 44, Endian.little);
    const player = MethodChannel('rembo/chat_audio');
    await player.invokeMethod<void>('play', wav);
    await player.invokeMethod<void>('stop');
    await expectLater(
      player.invokeMethod<void>('play', Uint8List(2)),
      throwsA(isA<PlatformException>()),
    );
  });
}
