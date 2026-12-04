import AVFoundation
import Flutter
import UIKit

@main
@objc class AppDelegate: FlutterAppDelegate, FlutterImplicitEngineDelegate {
  private var chatPlayer: AVAudioPlayer?

  override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }

  func didInitializeImplicitFlutterEngine(_ engineBridge: FlutterImplicitEngineBridge) {
    GeneratedPluginRegistrant.register(with: engineBridge.pluginRegistry)
    let channel = FlutterMethodChannel(
      name: "rembo/chat_audio",
      binaryMessenger: engineBridge.applicationRegistrar.messenger()
    )
    channel.setMethodCallHandler { [weak self] call, result in
      guard let self else {
        result(FlutterError(code: "audio", message: "Playback unavailable", details: nil))
        return
      }
      switch call.method {
      case "play":
        guard let bytes = call.arguments as? FlutterStandardTypedData,
              (44...(2 * 1024 * 1024)).contains(bytes.data.count) else {
          result(FlutterError(code: "audio", message: "Invalid WAV", details: nil))
          return
        }
        do {
          self.chatPlayer?.stop()
          let player = try AVAudioPlayer(data: bytes.data)
          self.chatPlayer = player
          guard player.play() else {
            self.chatPlayer = nil
            result(FlutterError(code: "audio", message: "Playback failed", details: nil))
            return
          }
          result(nil)
        } catch {
          self.chatPlayer = nil
          result(FlutterError(code: "audio", message: "Playback failed", details: nil))
        }
      case "stop":
        self.chatPlayer?.stop()
        self.chatPlayer = nil
        result(nil)
      default:
        result(FlutterMethodNotImplemented)
      }
    }
  }
}
