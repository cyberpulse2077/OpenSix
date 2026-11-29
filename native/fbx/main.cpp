#include <assimp/Exporter.hpp>
#include <assimp/Importer.hpp>
#include <assimp/scene.h>

#include <algorithm>
#include <cmath>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <memory>
#include <stdexcept>
#include <vector>

int wmain(int argc, wchar_t* argv[]) {
    if (argc != 3) {
        std::cerr << "Expected the input GLB and output FBX paths.\n";
        return 2;
    }

    try {
        std::ifstream input(std::filesystem::path(argv[1]), std::ios::binary | std::ios::ate);
        const auto length = input.tellg();
        if (length <= 0) throw std::runtime_error("Cannot read the GLB preview.");
        std::vector<char> bytes(static_cast<size_t>(length));
        input.seekg(0);
        if (!input.read(bytes.data(), length)) throw std::runtime_error("The GLB preview ended early.");

        Assimp::Importer importer;
        if (!importer.ReadFileFromMemory(bytes.data(), bytes.size(), 0, "glb")) {
            throw std::runtime_error(importer.GetErrorString());
        }
        std::unique_ptr<aiScene> scene(importer.GetOrphanedScene());
        // glTF materials carry metallic and roughness. The FBX exporter writes metallic as ReflectionFactor and roughness
        // as a Phong shininess exponent, which Blender reads back as metallic = ReflectionFactor and
        // roughness = 1 - sqrt(shininess) / 10. The glTF importer's own shininess ((1 - roughness)^2 * 1000) and the
        // exporter's default ReflectionFactor of 1 would make every material a near-mirror metal, so write the values
        // that give the same metallic and roughness back.
        for (unsigned i = 0; i < scene->mNumMaterials; ++i) {
            aiMaterial* material = scene->mMaterials[i];
            float metallic = 1.0f, roughness = 1.0f;
            material->Get(AI_MATKEY_METALLIC_FACTOR, metallic);
            material->Get(AI_MATKEY_ROUGHNESS_FACTOR, roughness);
            metallic = std::clamp(metallic, 0.0f, 1.0f);
            roughness = std::clamp(roughness, 0.0f, 1.0f);
            // glTF's specular factor (1 unless KHR_materials_specular sets it) is Blender's specular level 0.5. Blender reads
            // the level from the FBX as SpecularFactor * 2, and the FBX exporter's default SpecularFactor of 1 would give 1.0.
            float specular = 1.0f;
            material->Get(AI_MATKEY_SPECULAR_FACTOR, specular);
            const float specularFactor = 0.25f * std::clamp(specular, 0.0f, 1.0f);
            material->AddProperty(&specularFactor, 1, AI_MATKEY_SPECULAR_FACTOR);
            const float reflectivity = metallic;
            // A shininess of zero would make the exporter write a Lambert material, so keep it just above zero.
            const float shininess = std::max(0.01f, std::pow(10.0f * (1.0f - roughness), 2.0f));
            material->AddProperty(&reflectivity, 1, AI_MATKEY_REFLECTIVITY);
            material->AddProperty(&shininess, 1, AI_MATKEY_SHININESS);
        }
        if (!scene->mMetaData) scene->mMetaData = new aiMetadata();
        // glTF world units are meters. FBX records centimeters per world unit.
        for (const char* key : {"UnitScaleFactor", "OriginalUnitScaleFactor"}) {
            if (!scene->mMetaData->Set(key, 100.0)) scene->mMetaData->Add(key, 100.0);
        }

        // The glTF importer turns key times into float milliseconds. The animation player writes keys at k/30 s, and FBX has a
        // scene frame rate: when every key of every animation is within a thousandth of a frame of a 30 fps frame, snap the keys
        // to the frames exactly and say that the scene runs at 30 fps (FBX time mode 6). Other animations are left alone.
        constexpr double kFps = 30.0, kTolerance = 1e-3;
        auto onFrame = [&](const aiAnimation* animation, double time) {
            const double frame = time / animation->mTicksPerSecond * kFps;
            return std::abs(frame - std::round(frame)) < kTolerance;
        };
        bool animated = scene->mNumAnimations > 0, onGrid = animated;
        for (unsigned a = 0; a < scene->mNumAnimations && onGrid; ++a) {
            const aiAnimation* animation = scene->mAnimations[a];
            if (animation->mTicksPerSecond <= 0.0) { onGrid = false; break; }
            for (unsigned c = 0; c < animation->mNumChannels && onGrid; ++c) {
                const aiNodeAnim* channel = animation->mChannels[c];
                for (unsigned k = 0; k < channel->mNumPositionKeys; ++k) onGrid = onGrid && onFrame(animation, channel->mPositionKeys[k].mTime);
                for (unsigned k = 0; k < channel->mNumRotationKeys; ++k) onGrid = onGrid && onFrame(animation, channel->mRotationKeys[k].mTime);
                for (unsigned k = 0; k < channel->mNumScalingKeys; ++k) onGrid = onGrid && onFrame(animation, channel->mScalingKeys[k].mTime);
            }
        }
        if (animated && onGrid) {
            for (unsigned a = 0; a < scene->mNumAnimations; ++a) {
                aiAnimation* animation = scene->mAnimations[a];
                const auto snap = [&](double time) { return std::round(time / animation->mTicksPerSecond * kFps) / kFps * animation->mTicksPerSecond; };
                double last = 0.0;
                for (unsigned c = 0; c < animation->mNumChannels; ++c) {
                    aiNodeAnim* channel = animation->mChannels[c];
                    for (unsigned k = 0; k < channel->mNumPositionKeys; ++k) { channel->mPositionKeys[k].mTime = snap(channel->mPositionKeys[k].mTime); last = std::max(last, channel->mPositionKeys[k].mTime); }
                    for (unsigned k = 0; k < channel->mNumRotationKeys; ++k) { channel->mRotationKeys[k].mTime = snap(channel->mRotationKeys[k].mTime); last = std::max(last, channel->mRotationKeys[k].mTime); }
                    for (unsigned k = 0; k < channel->mNumScalingKeys; ++k) { channel->mScalingKeys[k].mTime = snap(channel->mScalingKeys[k].mTime); last = std::max(last, channel->mScalingKeys[k].mTime); }
                }
                animation->mDuration = last;
            }
            const int32_t thirtyFramesPerSecond = 6;
            if (!scene->mMetaData->Set("TimeMode", thirtyFramesPerSecond)) scene->mMetaData->Add("TimeMode", thirtyFramesPerSecond);
        }

        Assimp::Exporter exporter;
        const auto* fbx = exporter.ExportToBlob(scene.get(), "fbx");
        if (!fbx) throw std::runtime_error(exporter.GetErrorString());
        if (fbx->next) throw std::runtime_error("The FBX exporter produced unexpected sidecar files.");

        std::ofstream output(std::filesystem::path(argv[2]), std::ios::binary);
        output.write(static_cast<const char*>(fbx->data), static_cast<std::streamsize>(fbx->size));
        output.close();
        if (!output) throw std::runtime_error("Cannot write the FBX file.");
        return 0;
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
