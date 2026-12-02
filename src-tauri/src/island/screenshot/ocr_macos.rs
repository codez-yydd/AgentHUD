//! 用 macOS Vision 从截图像素提取文字。

use objc2::rc::{autoreleasepool, Retained};
use objc2::runtime::NSObjectProtocol;
use objc2::{msg_send, sel, AnyThread, ClassType};
use objc2_core_foundation::CFData;
use objc2_core_graphics::{
    CGBitmapInfo, CGColorRenderingIntent, CGColorSpace, CGDataProvider, CGImage, CGImageAlphaInfo,
    CGImageByteOrderInfo,
};
use objc2_foundation::{
    NSArray, NSDictionary, NSLocale, NSOperatingSystemVersion, NSProcessInfo, NSString,
};
use objc2_vision::{
    VNImageRequestHandler, VNRecognizeTextRequest, VNRequest, VNRequestTextRecognitionLevel,
};

use super::OcrResult;

pub(super) fn recognize_text(image: &image::RgbaImage) -> Result<OcrResult, String> {
    autoreleasepool(|_| {
        let minimum = NSOperatingSystemVersion {
            majorVersion: 10,
            minorVersion: 15,
            patchVersion: 0,
        };
        if !NSProcessInfo::processInfo().isOperatingSystemAtLeastVersion(minimum) {
            return Err("截图文字识别需要 macOS 10.15 或更新版本".into());
        }

        let (width, height) = (image.width() as usize, image.height() as usize);
        let data = CFData::from_bytes(image.as_raw());
        let provider = CGDataProvider::with_cf_data(Some(&data))
            .ok_or_else(|| "无法读取 OCR 位图像素".to_string())?;
        let color_space = CGColorSpace::new_device_rgb()
            .ok_or_else(|| "无法创建 OCR 位图颜色空间".to_string())?;
        // RGBA 每像素 4 字节。Vision 只使用颜色通道，截图的 alpha 字节直接跳过。
        let bitmap_info =
            CGBitmapInfo(CGImageByteOrderInfo::Order32Big.0 | CGImageAlphaInfo::NoneSkipLast.0);
        // SAFETY: 行宽与 RGBA 缓冲区一致，decode 为空且 provider 自持像素。
        let bitmap = unsafe {
            CGImage::new(
                width,
                height,
                8,
                32,
                width * 4,
                Some(&color_space),
                bitmap_info,
                Some(&provider),
                std::ptr::null(),
                false,
                CGColorRenderingIntent::RenderingIntentDefault,
            )
        }
        .ok_or_else(|| "无法创建 OCR 位图".to_string())?;

        let request = text_request();
        // SAFETY: 空选项字典满足 Vision 的类型约束。
        let handler = unsafe {
            VNImageRequestHandler::initWithCGImage_options(
                VNImageRequestHandler::alloc(),
                &bitmap,
                &NSDictionary::new(),
            )
        };
        let base_request: &VNRequest = &request;
        handler
            .performRequests_error(&NSArray::from_slice(&[base_request]))
            .map_err(|error| format!("macOS OCR 识别失败: {}", error.localizedDescription()))?;
        let lines: Vec<String> = request
            .results()
            .iter()
            .flat_map(|results| results.iter())
            .filter_map(|observation| observation.topCandidates(1).firstObject())
            .map(|candidate| candidate.string().to_string().trim().to_owned())
            .filter(|line| !line.is_empty())
            .collect();
        let ok = !lines.is_empty();
        Ok(OcrResult {
            ok,
            text: lines.join("\n"),
            lines,
            error: if ok {
                String::new()
            } else {
                "未识别到文字".into()
            },
        })
    })
}

fn text_request() -> Retained<VNRecognizeTextRequest> {
    let request = VNRecognizeTextRequest::new();
    let level = VNRequestTextRecognitionLevel::Accurate;
    request.setRecognitionLevel(level);
    // SAFETY: currentRevision 来自该请求类，始终是当前系统支持的算法版本。
    let revision: usize = unsafe { msg_send![VNRecognizeTextRequest::class(), currentRevision] };
    unsafe { request.setRevision(revision) };
    if revision >= 3 && request.respondsToSelector(sel!(setAutomaticallyDetectsLanguage:)) {
        request.setAutomaticallyDetectsLanguage(true);
    }

    // SAFETY: 已检查新方法是否可用，旧 API 接收当前系统的有效识别级别和算法版本。
    let supported = unsafe {
        if request.respondsToSelector(sel!(supportedRecognitionLanguagesAndReturnError:)) {
            request.supportedRecognitionLanguagesAndReturnError()
        } else {
            #[allow(deprecated)]
            VNRecognizeTextRequest::supportedRecognitionLanguagesForTextRecognitionLevel_revision_error(level, revision)
        }
    };
    if let Ok(supported) = supported {
        let prefer_traditional =
            NSLocale::preferredLanguages()
                .firstObject()
                .is_some_and(|locale| {
                    let tag = locale.to_string().to_ascii_lowercase();
                    tag.starts_with("zh-hant")
                        || matches!(tag.as_str(), "zh-tw" | "zh-hk" | "zh-mo")
                });
        // Apple Vision 识别中英混排时，中文需要排在英语之前。
        let desired = if prefer_traditional {
            ["zh-Hant", "zh-Hans", "en-US"]
        } else {
            ["zh-Hans", "zh-Hant", "en-US"]
        };
        let languages: Vec<_> = desired
            .iter()
            .map(|tag| NSString::from_str(tag))
            .filter(|tag| supported.containsObject(tag))
            .collect();
        if !languages.is_empty() {
            request.setRecognitionLanguages(&NSArray::from_retained_slice(&languages));
        }
    }
    request
}
