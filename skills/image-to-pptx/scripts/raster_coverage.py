from PIL import Image, ImageChops, ImageDraw

def raster_coverage(slides, root, size):
    pages=[]
    for slide in slides:
        bounds=Image.new('L',size,0);alpha=Image.new('L',size,0);assets=[]
        for item in slide.get('objects',[]):
            if item.get('type')!='image' or not item.get('asset'):continue
            box=item['pixelBox'];x,y,w,h=(round(box[key]) for key in ('x','y','w','h'))
            with Image.open(root/item['asset']) as image:
                mask=image.convert('RGBA').getchannel('A').resize((w,h),Image.Resampling.BILINEAR)
            layer=Image.new('L',size,0);layer.paste(mask,(x,y));alpha=ImageChops.lighter(alpha,layer)
            ImageDraw.Draw(bounds).rectangle((x,y,x+w-1,y+h-1),fill=255)
            histogram=mask.histogram();assets.append({'objectId':item['id'],'boxPixels':w*h,'alphaPixels':sum(index*count/255 for index,count in enumerate(histogram)),'edgeAlphaPixels':sum(histogram[1:255])})
        area=size[0]*size[1];bbox_pixels=sum(bounds.histogram()[1:]);alpha_pixels=sum(index*count/255 for index,count in enumerate(alpha.histogram()))
        pages.append({'slideId':slide['id'],'boundingBoxUnionShare':bbox_pixels/area,'alphaUnionShare':alpha_pixels/area,'assets':assets})
    return {'version':'1.0.0','kind':'raster-coverage','budgetBasis':'existing-bounding-box-budget-unchanged','pages':pages}
